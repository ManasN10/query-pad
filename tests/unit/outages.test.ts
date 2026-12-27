import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { cellSource, cellsOf } from '@query-pad/shared';
import { startWorker } from '@query-pad/runner';
import { connect, notebook, testEnvironment, until, type TestEnvironment } from '../support/setup.ts';

let environment: TestEnvironment;
beforeAll(async () => void (environment = await testEnvironment()));
afterAll(() => environment.close());

const first = (client: ReturnType<typeof connect>) => cellSource(cellsOf(client.doc).get(0));

test('without Redis, people on another server still catch up', async () => {
  const nowhere = { redisUrl: 'redis://127.0.0.1:1' };
  const [one, two] = [await environment.server(nowhere), await environment.server(nowhere)];
  const book = await notebook(one.url);
  const share = await book.share('EDITOR');
  const ada = connect({ server: () => one.url, docId: book.id, share });
  const ben = connect({ server: () => two.url, docId: book.id, share });
  await until(() => ada.online && ben.online, 'both to connect');
  first(ada).insert(0, 'no redis ');
  await until(() => first(ben).toString().startsWith('no redis '), 'the poll to bring the edit', 7000);
  ada.destroy();
  ben.destroy();
});

test('when saving fails, nobody sees the edit until it is saved', async () => {
  const server = await environment.server();
  const book = await notebook(server.url);
  const share = await book.share('EDITOR');
  const ada = connect({ server: () => server.url, docId: book.id, share });
  const ben = connect({ server: () => server.url, docId: book.id, share });
  await until(() => ada.online && ben.online, 'both to connect');

  const { append } = server.store;
  let failures = 0;
  server.store.append = async () => {
    failures++;
    throw new Error('disk full (made up for this test)');
  };
  first(ada).insert(0, 'one ');
  first(ada).insert(0, 'two ');
  await until(() => failures >= 2 && ada.saveState === 'not-saved', 'the save to fail and be tried again');
  expect(ada.pendingCount).toBe(2);
  expect(first(ben).toString()).not.toContain('one');

  server.store.append = append;
  await until(
    () => ada.saveState === 'saved' && first(ben).toString().startsWith('two one '),
    'the edits to arrive',
  );
  ada.destroy();
  ben.destroy();
});

test('edits queued behind a failed save are not saved without it', async () => {
  const server = await environment.server();
  const book = await notebook(server.url);
  const ada = connect({ server: () => server.url, docId: book.id, share: await book.share('EDITOR') });
  await until(() => ada.online, 'the connection');
  const before = (await server.store.updatesAfter(book.id, 0)).length;
  const { append } = server.store;
  let failed = false;
  server.store.append = async () => {
    server.store.append = append;
    await new Promise((done) => setTimeout(done, 100)); // The next edits pile up behind this one.
    failed = true;
    throw new Error('disk full (made up for this test)');
  };
  first(ada).insert(0, 'a');
  await new Promise((done) => setTimeout(done, 50));
  first(ada).insert(1, 'b');
  first(ada).insert(2, 'c');
  await until(() => failed, 'the save to fail');
  ada.destroy(); // Never comes back to fill the gap.
  await new Promise((done) => setTimeout(done, 200));
  expect((await server.store.updatesAfter(book.id, 0)).length).toBe(before);
});

test('deleting a notebook deletes its files, and unviewed results go after 24 hours', async () => {
  const server = await environment.server();
  const { id, owner } = await notebook(server.url);
  const uploaded = await fetch(`${server.url}/api/docs/${id}/files?name=a.csv`, {
    method: 'POST',
    headers: { cookie: owner.cookie },
    body: 'x\n1\n',
  });
  expect(uploaded.status).toBe(200);

  const results = join(environment.dataDir, 'results');
  await mkdir(results, { recursive: true });
  for (const [run, expires] of [
    ['old', '-1 minute'],
    ['new', '1 hour'],
  ] as const) {
    await writeFile(join(results, `${run}.json`), '{"columns":[],"rows":[],"truncated":false}');
    await server.store.pool.query(
      `INSERT INTO run (id, doc_id, cell_id, sql, source_hash, status, ms, result_path, expires_at)
       VALUES ($1, $2, 'c', 's', 'h', 'done', 1, $3, now() + $4::interval)`,
      [run, id, `results/${run}.json`, expires],
    );
  }
  const worker = await startWorker({ databaseUrl: environment.databaseUrl, dataDir: environment.dataDir });
  await worker.clean();
  await worker.stop();
  expect(await readdir(results)).toEqual(['new.json']);
  expect((await owner.call('GET', `/api/docs/${id}/runs/old`)).body).toEqual({ status: 'expired' });
  expect((await owner.call('GET', `/api/docs/${id}/runs/new`)).body.status).toBe('done');

  await owner.call('DELETE', `/api/docs/${id}`);
  expect(await readdir(results)).toEqual([]);
  await expect(stat(join(environment.dataDir, 'uploads', id))).rejects.toThrow('ENOENT');
});
