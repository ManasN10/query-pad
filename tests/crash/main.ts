import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as Y from 'yjs';
import { cellSource, cellsOf } from '@query-pad/shared';
import { connect, notebook, random, testEnvironment, until } from '../support/setup.ts';

/**
 * Kills a real server process while three people type. Kills take turns: just before an edit is
 * saved, between saving and confirming, between confirming and broadcasting, and at a random moment.
 * Every edit carries its own mark, so a confirmed edit that went missing is easy to find.
 */
const { values } = parseArgs({
  options: {
    kills: { type: 'string', default: '50' },
    seed: { type: 'string', default: '1' },
    out: { type: 'string' },
  },
});
const kills = Number(values.kills);
const rng = random(Number(values.seed));
const environment = await testEnvironment();
const main = resolve(import.meta.dirname, '../../packages/sync/src/main.ts');
const port = await freePort();
const url = `http://127.0.0.1:${port}`;

async function freePort() {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port: free } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return free;
}

async function startProcess(crashAt?: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [main], {
    env: { ...process.env, ...environment.env, PORT: String(port), CRASH_AT: crashAt ?? '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((done, fail) => {
    child.stdout!.once('data', () => done());
    child.once('exit', () => fail(new Error('the server stopped while starting')));
  });
  return child;
}

let server = await startProcess();
const book = await notebook(url);
const share = await book.share('EDITOR');
const confirmed = new Set<string>();

const people = ['a', 'b', 'c'].map((letter) => {
  const client = connect({ server: () => url, docId: book.id, share });
  const marks = new Map<number, string>();
  let count = 0;
  client.on('ack', (clientSeq) => confirmed.add(marks.get(clientSeq)!));
  const type = () => {
    const mark = `<${letter}${++count}>`;
    marks.set(count, mark);
    const text = cellSource(cellsOf(client.doc).get(0));
    // Between marks only, so no mark is ever split by a neighbor.
    const spot = text.toString().indexOf('<', rng.below(text.length));
    text.insert(spot < 0 ? text.length : spot, mark);
  };
  return { client, type, typed: () => count };
});
await until(() => people.every(({ client }) => client.online), 'everyone to connect');

const typing = setInterval(() => people.forEach((one) => rng.chance(0.7) && one.type()), 5);
const points = { 'before-save': 0, 'after-save': 0, 'after-ack': 0, random: 0 };
let missing = 0;
for (let kill = 0; kill < kills; kill++) {
  const point = (['before-save', 'after-save', 'after-ack', 'random'] as const)[kill % 4]!;
  points[point]++;
  // Replace the server by one that dies at the chosen point.
  const gone = new Promise((done) => server.once('exit', done));
  if (point === 'random') {
    await new Promise((done) => setTimeout(done, 100 + rng.below(400)));
    server.kill('SIGKILL');
    await gone;
  } else {
    server.kill('SIGKILL');
    await gone;
    server = await startProcess(`${point}:${1 + rng.below(30)}`);
    const signal = await new Promise((done) => server.once('exit', (_code, name) => done(name)));
    if (signal !== 'SIGKILL')
      throw new Error(`the server ended with ${String(signal)} instead of being killed`);
  }
  const before = [...confirmed];
  server = await startProcess();

  // Someone who was never connected opens the notebook and must see everything confirmed so far.
  const fresh = connect({ server: () => url, docId: book.id, share });
  await until(() => fresh.online, 'a new visitor to load the notebook');
  const text = cellSource(cellsOf(fresh.doc).get(0)).toString();
  const lost = before.filter((mark) => !text.includes(mark));
  missing += lost.length;
  if (lost.length)
    console.error(
      `kill ${kill + 1} (${point}): lost ${lost.length}, starting with ${lost.slice(0, 5).join(' ')}`,
    );
  else console.log(`kill ${kill + 1} (${point}): all ${before.length} confirmed edits are there`);
  fresh.destroy();
}
clearInterval(typing);
await until(() => people.every(({ client }) => client.online && !client.pendingCount), 'all saves', 30_000);

const typed = people.reduce((sum, one) => sum + one.typed(), 0);
const { doc } = await loadFromDatabase();
const final = cellSource(cellsOf(doc).get(0)).toString();
const repeated = [...confirmed].filter((mark) => final.split(mark).length !== 2).length;
people.forEach(({ client }) => client.destroy());
server.kill('SIGKILL');
await environment.close();

async function loadFromDatabase() {
  const viewer = connect({ server: () => url, docId: book.id, share });
  await until(() => viewer.online, 'the final document');
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(viewer.doc));
  viewer.destroy();
  return { doc: copy };
}

const summary = {
  kills,
  points,
  editsTyped: typed,
  editsConfirmed: confirmed.size,
  lost: missing,
  lostOrRepeatedAtEnd: repeated,
};
console.log(JSON.stringify(summary, null, 2));
if (values.out) {
  await mkdir('docs/results', { recursive: true });
  await writeFile(values.out, JSON.stringify({ date: new Date().toISOString(), ...summary }, null, 2) + '\n');
}
process.exit(missing || repeated || confirmed.size !== typed ? 1 : 0);
