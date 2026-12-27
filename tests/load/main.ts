import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as Y from 'yjs';
import { cellSource, cellsOf } from '@query-pad/shared';
import { sameDocument } from '@query-pad/sync';
import { connect, notebook, random, testEnvironment, until } from '../support/setup.ts';

/**
 * Everyone types five characters a second in one notebook, spread over two server processes.
 *   confirmed: from typing a character until the server says it is saved
 *   seen:      from typing a character until another person's copy shows it
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seconds: { type: 'string', default: '20' }, out: { type: 'string' } },
});
const groups = (positionals.length ? positionals : ['2', '10', '50']).map(Number);
const seconds = Number(values.seconds);
const INTERVAL_MS = 200;

const environment = await testEnvironment();
const processes: ChildProcess[] = [];
async function startServer() {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, '../../packages/sync/src/main.ts')], {
    env: { ...process.env, ...environment.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  processes.push(child);
  return new Promise<string>((done) =>
    child.stdout!.once('data', (line: Buffer) => done(/http\S+/.exec(line.toString())![0])),
  );
}
const urls = [await startServer(), await startServer()];

const percentile = (sorted: number[], p: number) =>
  Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(1));
const stats = (samples: number[]) => {
  const sorted = samples.sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99) };
};

async function measure(users: number) {
  const book = await notebook(urls[0]!);
  const share = await book.share('EDITOR');
  const rng = random(users);
  const confirmed: number[] = [];
  const seen: number[] = [];
  const sentAt = new Map<string, number>();
  const people = Array.from({ length: users }, (_, index) => {
    const client = connect({ server: () => urls[index % 2]!, docId: book.id, share });
    const typed = new Map<number, number>();
    let count = 0;
    client.on('ack', (clientSeq) => confirmed.push(performance.now() - typed.get(clientSeq)!));
    client.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== client) return;
      const now = performance.now();
      for (const { id } of Y.decodeUpdate(update).structs) {
        const start = sentAt.get(`${id.client}:${id.clock}`);
        if (start !== undefined) seen.push(now - start);
      }
    });
    const type = () => {
      const text = cellSource(cellsOf(client.doc).get(0));
      const clock = Y.getState(client.doc.store, client.doc.clientID);
      const now = performance.now();
      typed.set(++count, now);
      sentAt.set(`${client.doc.clientID}:${clock}`, now);
      text.insert(rng.below(text.length + 1), 'x');
    };
    return { client, type, typed: () => count };
  });
  await until(() => people.every(({ client }) => client.online), 'everyone to connect', 30_000);

  const timers: NodeJS.Timeout[] = [];
  for (const { type } of people) {
    timers.push(setTimeout(() => timers.push(setInterval(type, INTERVAL_MS)), rng.below(INTERVAL_MS)));
  }
  await new Promise((done) => setTimeout(done, seconds * 1000));
  timers.forEach((timer) => clearInterval(timer));
  await until(() => people.every(({ client }) => !client.pendingCount), 'all saves', 60_000);
  await until(
    () => people.every(({ client }) => sameDocument(client.doc, people[0]!.client.doc)),
    'same text',
    60_000,
  );
  const edits = people.reduce((sum, one) => sum + one.typed(), 0);
  people.forEach(({ client }) => client.destroy());
  if (seen.length !== edits * (users - 1))
    throw new Error(`expected ${edits * (users - 1)} deliveries, saw ${seen.length}`);
  return {
    users,
    edits,
    editsPerSecond: Math.round(edits / seconds),
    confirmedMs: stats(confirmed),
    seenMs: stats(seen),
  };
}

const results = [];
for (const users of groups) {
  const result = await measure(users);
  results.push(result);
  console.log(JSON.stringify(result));
}
processes.forEach((child) => child.kill());
await environment.close();
if (values.out) {
  await mkdir('docs/results', { recursive: true });
  const machine = {
    cpu: cpus()[0]?.model,
    cores: availableParallelism(),
    memoryGb: Math.round(totalmem() / 2 ** 30),
    note: 'Clients, two servers, PostgreSQL and Redis shared this one machine, so there is no real network delay.',
  };
  await writeFile(
    values.out,
    JSON.stringify({ date: new Date().toISOString(), seconds, machine, results }, null, 2) + '\n',
  );
}
process.exit(0);
