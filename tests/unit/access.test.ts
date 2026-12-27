import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { cellSource, cellsOf, encodeBytes, type ServerMessage } from '@query-pad/shared';
import { readConfig, Tokens, type Server } from '@query-pad/sync';
import {
  connect,
  linkTicket,
  notebook,
  person,
  SECRET,
  testEnvironment,
  until,
  type TestEnvironment,
} from '../support/setup.ts';

let environment: TestEnvironment;
let server: Server;
let book: Awaited<ReturnType<typeof notebook>>;

beforeAll(async () => {
  environment = await testEnvironment();
  server = await environment.server();
  book = await notebook(server.url);
});
afterAll(() => environment.close());

/** Talks to the socket by hand, the way an attacker would. */
async function raw(messages: unknown[], headers: Record<string, string> = {}) {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/ws`, { headers });
  const received: ServerMessage[] = [];
  socket.on('message', (data) => received.push(JSON.parse(data.toString())));
  const closed = new Promise<number>((done) => {
    socket.on('close', done);
    socket.on('error', () => done(-1));
  });
  await new Promise((done) => socket.on('open', done).on('error', done));
  for (const message of messages) if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  return { received, closed, socket };
}

const hello = (token: string, docId = book.id) => ({
  t: 'hello', token, docId, clientId: 'intruder', stateVector: encodeBytes(Y.encodeStateVector(new Y.Doc())),
}); // prettier-ignore
const edit = () => {
  const doc = new Y.Doc();
  doc.getArray('cells').push(['intruder was here']);
  return { t: 'edit', clientSeq: 1, update: encodeBytes(Y.encodeStateAsUpdate(doc)) };
};
const savedCount = async () => (await server.store.updatesAfter(book.id, 0)).length;

describe('AC6: the socket gives nothing to someone without access', () => {
  const ticket = { userId: 'dev:owner', linkHash: null, name: 'X' };
  const mine = new Tokens(SECRET);
  const cases: [string, () => string | Promise<string>][] = [
    ['no token', () => ''],
    ['nonsense', () => 'abc.def'],
    ['an expired token', () => mine.ticket({ docId: book.id, ...ticket }, -1)],
    [
      'a token signed with another secret',
      () => new Tokens('x'.repeat(40)).ticket({ docId: book.id, ...ticket }),
    ],
    [
      'a changed token',
      () => mine.ticket({ docId: book.id, ...ticket }).replace(/^./, (c) => (c === 'e' ? 'f' : 'e')),
    ],
    ['a token for another notebook', () => mine.ticket({ docId: 'other', ...ticket })],
    ['a session cookie used as a token', () => mine.session('dev:owner')],
    ['a valid token of a stranger', () => mine.ticket({ docId: book.id, ...ticket, userId: 'dev:stranger' })],
  ];
  test.each(cases)('%s', async (_name, token) => {
    const before = await savedCount();
    const { received, closed } = await raw([hello(await token()), edit(), { t: 'run', cellId: 'x' }]);
    expect([4400, 4401, 4403]).toContain(await closed);
    expect(received.filter((message) => message.t !== 'error')).toEqual([]);
    expect(await savedCount()).toBe(before);
  });

  test('an edit before saying hello', async () => {
    const before = await savedCount();
    const { received, closed } = await raw([edit()]);
    expect(await closed).toBe(4401);
    expect(received).toEqual([{ t: 'error', code: 'unauthorized' }]);
    expect(await savedCount()).toBe(before);
  });

  test('a page on another website', async () => {
    const { closed } = await raw([], { origin: 'https://evil.example' });
    expect(await closed).toBe(-1);
  });
});

describe('roles', () => {
  test('a viewer can read, but not edit or run', async () => {
    const share = await book.share('VIEWER');
    const viewer = connect({ server: () => server.url, docId: book.id, share });
    await until(() => viewer.online, 'the viewer to connect');
    expect(viewer.role).toBe('VIEWER');
    expect(cellSource(cellsOf(viewer.doc).get(0)).toString()).toContain('SELECT');

    const errors: string[] = [];
    viewer.on('error', (code) => errors.push(code));
    viewer.run(cellsOf(viewer.doc).get(0).get('id') as string);
    await until(() => errors.length === 1, 'the run to be refused');
    const before = await savedCount();
    let rejected = false;
    viewer.on('rejected', () => (rejected = true));
    cellSource(cellsOf(viewer.doc).get(0)).insert(0, 'x');
    await until(() => rejected, 'the edit to be refused');
    viewer.destroy();
    expect(errors).toEqual(['forbidden', 'forbidden']);
    expect(await savedCount()).toBe(before);
  });

  test('turning off links stops people who are already connected', async () => {
    const other = await notebook(server.url);
    const share = await other.share('EDITOR');
    const editor = connect({ server: () => server.url, docId: other.id, share });
    const reader = connect({ server: () => server.url, docId: other.id, share });
    await until(() => editor.online && reader.online, 'both to connect');
    await other.owner.call('DELETE', `/api/docs/${other.id}/share`);
    let rejected = false;
    editor.on('rejected', () => (rejected = true));
    cellSource(cellsOf(editor.doc).get(0)).insert(0, 'x');
    await until(() => rejected, 'the edit to be refused');
    await until(() => !reader.online, 'the reader to be cut off', 7000);
    await expect(linkTicket(server.url, other.id, share)).rejects.toThrow('404');
    editor.destroy();
    reader.destroy();
  });

  test('an expired link gives no access', async () => {
    const share = await book.share('EDITOR');
    await server.store.pool.query("UPDATE share_link SET expires_at = now() - interval '1 second'");
    await expect(linkTicket(server.url, book.id, share)).rejects.toThrow('404');
  });

  test('the HTTP API follows the same roles', async () => {
    const stranger = await person(server.url, 'Stranger');
    for (const path of ['', '/files', '/runs/any']) {
      expect((await stranger.call('GET', `/api/docs/${book.id}${path}`)).status).toBe(404);
    }
    const share = await book.share('VIEWER');
    const asViewer = (method: string, path: string) =>
      fetch(`${server.url}/api/docs/${book.id}${path}`, {
        method,
        headers: { 'x-share-token': share },
        body: '{}',
      });
    expect((await asViewer('PATCH', '')).status).toBe(403);
    expect((await asViewer('POST', '/share')).status).toBe(403);
    expect((await asViewer('POST', '/files?name=a.csv')).status).toBe(403);
    expect((await asViewer('DELETE', '')).status).toBe(403);
  });

  test('a run can only be read through its own notebook', async () => {
    const other = await notebook(server.url);
    await server.store.pool.query(
      "INSERT INTO run (id, doc_id, cell_id, sql, source_hash, status, error) VALUES ('secret', $1, 'c', 's', 'h', 'failed', 'e')",
      [other.id],
    );
    expect((await other.owner.call('GET', `/api/docs/${other.id}/runs/secret`)).status).toBe(200);
    const stranger = await person(server.url, 'Mallory');
    const own = await stranger.call('POST', '/api/docs', { title: 'Mine' });
    expect((await stranger.call('GET', `/api/docs/${own.body.id}/runs/secret`)).status).toBe(404);
  });

  test('another website cannot use a session', async () => {
    const reply = await fetch(`${server.url}/api/docs`, {
      method: 'POST',
      headers: { cookie: book.owner.cookie, origin: 'https://evil.example' },
      body: JSON.stringify({ title: 'x' }),
    });
    expect(reply.status).toBe(403);
  });
});

describe('sign-in', () => {
  test('the test sign-in never works in production', async () => {
    const base = { SESSION_SECRET: SECRET, NODE_ENV: 'production' };
    expect(() => readConfig({ ...base, ALLOW_DEV_LOGIN: 'true' })).toThrow(/production/);
    expect(readConfig(base).allowDevLogin).toBe(false);
    const production = await environment.server({ allowDevLogin: readConfig(base).allowDevLogin });
    const reply = await fetch(`${production.url}/api/dev-login`, { method: 'POST', body: '{"name":"Eve"}' });
    expect(reply.status).toBe(404);
    expect(reply.headers.getSetCookie()).toEqual([]);
  });

  test('a server without a long secret does not start', () => {
    expect(() => readConfig({ SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
  });

  test('GitHub sign-in, against a stand-in for GitHub', async () => {
    const asked: string[] = [];
    const github = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      const reply = request.url === '/user' ? { id: 42, login: 'octo' } : { access_token: 'token' };
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    });
    await new Promise<void>((done) => github.listen(0, '127.0.0.1', done));
    const site = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
    const signed = await environment.server({
      github: { clientId: 'id', clientSecret: 'secret', site, api: site },
    });

    const start = await fetch(`${signed.url}/auth/github`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const back = (query: string, headers = {}) =>
      fetch(`${signed.url}/auth/github/callback?${query}`, { redirect: 'manual', headers });

    expect((await back(`code=c&state=${state}`)).status).toBe(400);
    expect((await back('code=c&state=wrong', { cookie })).status).toBe(400);
    expect(asked).toEqual([]);
    const finished = await back(`code=c&state=${state}`, { cookie });
    expect(finished.status).toBe(302);
    const session = finished.headers.getSetCookie().find((value) => value.startsWith('pad_session='))!;
    const me = await fetch(`${signed.url}/api/me`, { headers: { cookie: session.split(';')[0]! } });
    expect(await me.json()).toMatchObject({ user: { id: 'github:42', name: 'octo' } });
    github.close();
  });

  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = process.env;
  test.skipIf(!id || !secret)(
    'live: GitHub knows this app (needs GITHUB_CLIENT_ID and _SECRET)',
    async () => {
      const reply = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: id, client_secret: secret, code: 'not-a-real-code' }),
      });
      // GitHub checks the app before the code, so this answer means that the id and secret are right.
      expect(await reply.json()).toMatchObject({ error: 'bad_verification_code' });
    },
  );
});
