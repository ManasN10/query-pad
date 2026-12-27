/**
 * Starts two sync servers and the query runner, makes a shared notebook and opens it twice.
 * With --check it runs one query through the whole system and exits.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import * as Y from 'yjs';
import { cellId, cellsOf, PadClient, runsOf, type Socket } from '@query-pad/shared';

const check = process.argv.includes('--check');
const root = resolve(import.meta.dirname, '..');
const ports = [Number(process.env.PORT_ONE || 22301), Number(process.env.PORT_TWO || 22302)] as const;
const urls = ports.map((port) => `http://127.0.0.1:${port}`) as [string, string];
const children: ChildProcess[] = [];

function start(file: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [resolve(root, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  return new Promise<void>((ready, fail) => {
    child.stdout!.once('data', () => ready());
    child.once('exit', (code) => {
      fail(new Error(`${file} stopped with code ${code}`));
    });
  });
}
const stop = (code: number) => {
  children.forEach((child) => child.kill());
  process.exit(code);
};

try {
  await start('packages/sync/src/main.ts', { PORT: String(ports[0]) });
  await start('packages/sync/src/main.ts', { PORT: String(ports[1]) });
  await start('packages/runner/src/main.ts');

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const reply = await fetch(urls[0] + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!reply.ok) throw new Error(`${path}: ${reply.status} ${await reply.text()}`);
    return reply;
  };
  const login = await post('/api/dev-login', { name: 'Demo owner' });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const { id } = (await (await post('/api/docs', { title: 'Late flights in July' }, { cookie })).json()) as {
    id: string;
  };
  const share = await post(`/api/docs/${id}/share`, { role: 'EDITOR' }, { cookie });
  const { path } = (await share.json()) as { path: string };

  if (check) {
    await runOnce(id, cookie);
    console.log('The demo works: a query ran and its result came back through the second server.');
    stop(0);
  }

  const links = urls.map((url) => url + path);
  console.log(
    `\nOne notebook, two servers. Open both, give each a different name, and type in both:\n  ${links.join('\n  ')}`,
  );
  console.log(`\nTo make your own notebooks, sign in at ${urls[0]}\nPress Ctrl+C to stop.`);
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  for (const link of links) spawn(opener, [link], { stdio: 'ignore' }).on('error', () => {});
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop(0));
} catch (error) {
  console.error((error as Error).message);
  stop(1);
}

async function runOnce(docId: string, cookie: string) {
  const doc = new Y.Doc();
  const client = new PadClient({
    docId,
    doc,
    openSocket: () => new WebSocket(`${urls[1].replace('http', 'ws')}/ws`) as unknown as Socket,
    async getToken() {
      const reply = await fetch(`${urls[1]}/api/docs/${docId}/ticket`, {
        method: 'POST',
        headers: { cookie },
        body: '{}',
      });
      return ((await reply.json()) as { token: string }).token;
    },
  });
  await new Promise<void>((done, fail) => {
    setTimeout(() => fail(new Error('The demo query did not finish in 30 seconds.')), 30_000).unref();
    client.on('synced', () => client.run(cellId(cellsOf(doc).get(0))));
    runsOf(doc).observe(() => {
      const [run] = [...runsOf(doc).values()];
      if (run?.status === 'done') done();
      if (run?.status === 'failed') fail(new Error('The demo query failed.'));
    });
    client.start();
  });
  client.destroy();
}
