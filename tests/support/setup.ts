import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { PadClient, type Outbox, type PendingEdit, type Socket } from '@query-pad/shared';
import { readConfig, startServer, type Config, type Server } from '@query-pad/sync';

export const SECRET = 'test-secret-that-is-long-enough-to-use';
const ADMIN_URL = process.env.DATABASE_URL || 'postgres://pad:pad@127.0.0.1:22310/pad';

/** An empty database and data folder of its own for each test, removed afterwards. */
export async function testEnvironment() {
  const database = `test_${randomBytes(6).toString('hex')}`;
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  await admin(`CREATE DATABASE ${database}`);
  const dataDir = await mkdtemp(join(tmpdir(), 'query-pad-'));
  const env = {
    SESSION_SECRET: SECRET,
    DATABASE_URL: url.href,
    DATA_DIR: dataDir,
    REDIS_URL: process.env.REDIS_URL,
  };
  const servers: Server[] = [];
  return {
    env,
    dataDir,
    databaseUrl: url.href,
    async server(changes: Partial<Config> = {}) {
      const server = await startServer({ ...readConfig(env), port: 0, ...changes });
      servers.push(server);
      return server;
    },
    async close() {
      await Promise.all(servers.map((server) => server.stop().catch(() => {})));
      await admin(`DROP DATABASE ${database} WITH (FORCE)`);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
export type TestEnvironment = Awaited<ReturnType<typeof testEnvironment>>;

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: ADMIN_URL });
  await client.connect();
  await client.query(sql).finally(() => client.end());
}

export class MemoryOutbox implements Outbox {
  readonly edits = new Map<number, PendingEdit>();
  async put(edit: PendingEdit) {
    this.edits.set(edit.clientSeq, edit);
  }
  async remove(clientSeq: number) {
    this.edits.delete(clientSeq);
  }
}

export function openSocket(serverUrl: string): Socket {
  const ws = new WebSocket(`${serverUrl.replace('http', 'ws')}/ws`);
  const socket: Socket = {
    send: (data) => ws.send(data),
    close: () => ws.terminate(),
    onopen: null,
    onmessage: null,
    onclose: null,
  };
  ws.on('open', () => socket.onopen?.());
  ws.on('message', (data) => socket.onmessage?.({ data: data.toString() }));
  ws.on('close', () => socket.onclose?.());
  ws.on('error', () => {});
  return socket;
}

/** A signed-in person talking to the HTTP API. */
export async function person(serverUrl: string, name: string) {
  const response = await fetch(`${serverUrl}/api/dev-login`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
  const call = async (method: string, path: string, body?: unknown, base = serverUrl) => {
    const reply = await fetch(base + path, {
      method,
      headers: { cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: reply.status, body: await reply.json() };
  };
  return { name, cookie, call };
}
export type Person = Awaited<ReturnType<typeof person>>;

/** One owner with a notebook, and an editor link others can use. */
export async function notebook(serverUrl: string) {
  const owner = await person(serverUrl, 'Owner');
  const { body: doc } = await owner.call('POST', '/api/docs', { title: 'Test notebook' });
  const share = async (role: 'EDITOR' | 'VIEWER') => {
    const { body } = await owner.call('POST', `/api/docs/${doc.id}/share`, { role });
    return (body.path as string).split('share=')[1]!;
  };
  return { id: doc.id as string, owner, share };
}

export async function linkTicket(
  serverUrl: string,
  docId: string,
  share: string,
  name = 'Guest',
): Promise<string> {
  const response = await fetch(`${serverUrl}/api/docs/${docId}/ticket`, {
    method: 'POST',
    headers: { 'x-share-token': share },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(`ticket refused: ${response.status}`);
  return ((await response.json()) as { token: string }).token;
}

export function connect(options: {
  server: () => string;
  docId: string;
  share: string;
  doc?: Y.Doc;
  outbox?: Outbox;
  socket?: (url: string) => Socket;
}) {
  const client = new PadClient({
    docId: options.docId,
    doc: options.doc ?? new Y.Doc(),
    outbox: options.outbox,
    maxRetryMs: 300,
    getToken: () => linkTicket(options.server(), options.docId, options.share),
    openSocket: () => (options.socket ?? openSocket)(options.server()),
  });
  client.start();
  return client;
}

export async function until(check: () => boolean | Promise<boolean>, what: string, limitMs = 15_000) {
  const end = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Small seeded random generator, so a failing seed can be run again. */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}
