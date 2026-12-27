/**
 * Runs one query, then exits. This file is the whole program inside the sandbox container, which
 * has no network, no secrets and no writable folder. It gets a job on standard input and answers
 * with two lines: "ready" once the tables are loaded, then the result as JSON.
 */
import { DuckDBInstance } from '@duckdb/node-api';

interface Job {
  sql: string;
  tables: { name: string; format: 'csv' | 'parquet'; file: string }[];
  maxRows: number;
  maxBytes: number;
}

let input = '';
for await (const chunk of process.stdin) input += chunk;
const job = JSON.parse(input) as Job;

const answer = (value: unknown) =>
  new Promise((done) => process.stdout.write(JSON.stringify(value) + '\n', done));

async function main() {
  const instance = await DuckDBInstance.create(':memory:', { threads: '2', memory_limit: '512MB' });
  const db = await instance.connect();
  await db.run("SET temp_directory = ''");
  for (const { name, format, file } of job.tables) {
    const reader = format === 'csv' ? 'read_csv' : 'read_parquet';
    try {
      await db.run(`CREATE TABLE "${name}" AS SELECT * FROM ${reader}('/data/${file}')`);
    } catch (error) {
      throw new Error(`The table ${name} could not be loaded. ${(error as Error).message}`, { cause: error });
    }
  }
  // From here on the person's SQL decides what happens, so close every door and lock them.
  for (const setting of [
    'autoinstall_known_extensions = false',
    'autoload_known_extensions = false',
    'allow_community_extensions = false',
    'allow_persistent_secrets = false',
    'enable_external_access = false',
    'lock_configuration = true',
  ]) {
    await db.run(`SET ${setting}`);
  }
  await new Promise((done) => process.stdout.write('ready\n', done));

  const started = performance.now();
  const statements = await db.extractStatements(job.sql);
  if (!statements.count) throw new Error('There is no query to run.');
  let columns: { name: string; type: string }[] = [];
  let rows: unknown[][] = [];
  for (let index = 0; index < statements.count; index++) {
    const prepared = await statements.prepare(index);
    if (index < statements.count - 1) {
      await prepared.run();
      continue;
    }
    const reader = await prepared.streamAndReadUntil(job.maxRows + 1);
    const types = reader.columnTypes();
    columns = reader.columnNames().map((name, column) => ({ name, type: String(types[column]) }));
    rows = reader.getRowsJson();
  }
  const ms = Math.round(performance.now() - started);
  const truncated = rows.length > job.maxRows;
  const text = JSON.stringify({ columns, rows: rows.slice(0, job.maxRows), truncated });
  if (text.length > job.maxBytes)
    throw new Error('The result is too large to show. Select fewer or shorter values.');
  await answer({ ok: true, ms, rows: Math.min(rows.length, job.maxRows), result: text });
}

await main().catch((error: Error) => answer({ ok: false, error: error.message }));
process.exit(0);
