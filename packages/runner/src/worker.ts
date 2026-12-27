import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { Sandbox, type TableFile } from './sandbox.ts';

export { Sandbox, type TableFile } from './sandbox.ts';

export interface WorkerOptions {
  databaseUrl: string;
  dataDir: string;
  /** Queries running at the same time. */
  parallel?: number;
}

const POLL_MS = 1000;
const CLEAN_MS = 5 * 60_000;
const BUNDLED_DIR = resolve(import.meta.dirname, '../../../data');

export const bundledTables: TableFile[] = ['flights', 'weather'].map((name) => ({
  name,
  format: 'parquet',
  path: join(BUNDLED_DIR, `${name}.parquet`),
}));

interface Claimed {
  id: string;
  doc_id: string;
  sql: string;
}

/** Takes queries from the `run` table one by one, runs each in the sandbox and stores the result. */
export async function startWorker({ databaseUrl, dataDir, parallel = 2 }: WorkerOptions) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: parallel + 2 });
  pool.on('error', (error) => console.error('database connection lost:', error.message));
  await mkdir(join(dataDir, 'results'), { recursive: true });
  const sandbox = await Sandbox.prepare(dataDir);
  let stopped = false;
  const active = new Set<Promise<void>>();

  async function claim(): Promise<Claimed | undefined> {
    // SKIP LOCKED lets several workers share the queue without taking the same query.
    const { rows } = await pool.query<Claimed>(
      `UPDATE run SET status = 'running', started_at = now()
       WHERE id = (SELECT id FROM run WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id, doc_id, sql`,
    );
    return rows[0];
  }

  async function execute(run: Claimed) {
    const { rows: files } = await pool.query<{ table_name: string; format: 'csv' | 'parquet'; path: string }>(
      'SELECT table_name, format, path FROM doc_file WHERE doc_id = $1',
      [run.doc_id],
    );
    const uploads = files.map((file) => ({
      name: file.table_name,
      format: file.format,
      path: join(dataDir, file.path),
    }));
    // Loading only the tables a query mentions keeps a 50 MB upload from slowing every other query.
    const tables = [...bundledTables, ...uploads].filter(({ name }) => run.sql.toLowerCase().includes(name));
    const outcome = await sandbox.run(run.sql, tables);
    let path: string | null = null;
    if (outcome.ok) {
      path = join('results', `${run.id}.json`);
      await writeFile(join(dataDir, `${path}.part`), outcome.result);
      await rename(join(dataDir, `${path}.part`), join(dataDir, path));
    }
    const { rowCount } = await pool.query(
      `UPDATE run SET status = $2, error = $3, rows = $4, ms = $5, result_path = $6, expires_at = now() + interval '24 hours'
       WHERE id = $1 AND status = 'running'`,
      [
        run.id,
        outcome.ok ? 'done' : 'failed',
        outcome.ok ? null : outcome.error,
        outcome.ok ? outcome.rows : null,
        outcome.ms,
        path,
      ],
    );
    // The notebook was deleted while the query ran.
    if (!rowCount && path) await rm(join(dataDir, path), { force: true });
    await pool.query("SELECT pg_notify('run_changed', $1)", [`${run.doc_id} ${run.id}`]);
  }

  async function fill() {
    while (!stopped && active.size < parallel) {
      const run = await claim();
      if (!run) return;
      const work = execute(run)
        .catch((error: Error) => console.error(`run ${run.id} failed:`, error.message))
        .finally(() => {
          active.delete(work);
          void wake();
        });
      active.add(work);
    }
  }
  let filling: Promise<void> | null = null;
  const wake = () =>
    (filling ??= fill()
      .catch((error: Error) => console.error('queue check failed:', error.message))
      .finally(() => (filling = null)));

  /** Removes results nobody has opened for 24 hours, and files whose run no longer exists. */
  async function clean() {
    const { rows } = await pool.query<{ result_path: string }>(
      'SELECT result_path FROM run WHERE result_path IS NOT NULL AND expires_at < now()',
    );
    for (const { result_path } of rows) await rm(join(dataDir, result_path), { force: true });
    await pool.query('UPDATE run SET result_path = NULL WHERE result_path = ANY($1)', [
      rows.map((row) => row.result_path),
    ]);
    const names = (await readdir(join(dataDir, 'results'))).filter((name) => name.endsWith('.json'));
    const { rows: known } = await pool.query<{ id: string }>('SELECT id FROM run WHERE id = ANY($1)', [
      names.map((name) => name.slice(0, -'.json'.length)),
    ]);
    const keep = new Set(known.map((row) => `${row.id}.json`));
    for (const name of names) if (!keep.has(name)) await rm(join(dataDir, 'results', name), { force: true });
    return rows.length;
  }

  const listener = new pg.Client({ connectionString: databaseUrl });
  listener.on('error', () => {}); // Polling still finds the work.
  listener.on('notification', () => void wake());
  await listener.connect();
  await listener.query('LISTEN run_queued');
  const timers = [
    setInterval(() => void wake(), POLL_MS),
    setInterval(
      () => void clean().catch((error: Error) => console.error('cleanup failed:', error.message)),
      CLEAN_MS,
    ),
  ];
  void wake();

  return {
    clean,
    async stop() {
      stopped = true;
      timers.forEach(clearInterval);
      await filling;
      await Promise.all(active);
      await listener.end().catch(() => {});
      await pool.end();
    },
  };
}
export type Worker = Awaited<ReturnType<typeof startWorker>>;
