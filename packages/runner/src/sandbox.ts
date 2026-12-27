import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

export interface TableFile {
  name: string;
  format: 'csv' | 'parquet';
  path: string;
}

export type QueryOutcome =
  { ok: true; ms: number; rows: number; result: string } | { ok: false; error: string; ms: number | null };

const IMAGE = 'node:26-slim';
const QUERY_LIMIT_MS = 10_000;
/** Starting the container and loading the tables. A large upload takes a few seconds. */
const LOAD_LIMIT_MS = 30_000;
const MAX_ROWS = 10_000;
const MAX_RESULT_BYTES = 20_000_000;

const answer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), ms: z.number(), rows: z.number(), result: z.string() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/**
 * Runs each query in a container of its own. DuckDB's locked settings are the first wall. The
 * container is the second one, and it holds even if DuckDB has a hole: no network, a read-only file
 * system with only this notebook's tables, no privileges, no environment, and hard limits on
 * memory and processes.
 */
export class Sandbox {
  #program: string;

  private constructor(program: string) {
    this.#program = program;
  }

  /** Collects the program and its Linux libraries into one folder that containers can mount. */
  static async prepare(dataDir: string) {
    const require = createRequire(import.meta.url);
    const api = dirname(require.resolve('@duckdb/node-api/package.json'));
    const { version } = require('@duckdb/node-api/package.json') as { version: string };
    const program = join(dataDir, 'sandbox', version);
    const packages = join(program, 'node_modules/@duckdb');
    const store = dirname(await realpath(api));
    if (!(await stat(join(packages, 'node-bindings')).catch(() => null))) {
      const draft = `${program}.${randomUUID()}`;
      await mkdir(join(draft, 'node_modules/@duckdb'), { recursive: true });
      const bindings = await realpath(join(store, 'node-bindings'));
      const linux = `node-bindings-linux-${process.arch}`;
      for (const [name, from] of [
        ['node-api', api],
        [linux, join(dirname(bindings), linux)],
        ['node-bindings', bindings],
      ] as const) {
        await cp(await realpath(from), join(draft, 'node_modules/@duckdb', name), { recursive: true });
      }
      await rename(draft, program).catch(() => rm(draft, { recursive: true, force: true }));
    }
    await cp(resolve(import.meta.dirname, 'child.ts'), join(program, 'child.ts'));
    return new Sandbox(program);
  }

  /** The options are the security boundary. Add an attack to the list before changing one. */
  containerArguments(name: string, tables: TableFile[], command: string[]) {
    return [
      'run', '--rm', '--interactive', '--name', name,
      '--label', 'query-pad=query',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--user', '65534:65534',
      '--memory', '768m', '--memory-swap', '768m',
      '--cpus', '2',
      '--pids-limit', '64',
      '--ulimit', 'core=0',
      '--log-driver', 'none',
      '--volume', `${this.#program}:/app:ro`,
      ...tables.flatMap((table) => ['--volume', `${resolve(table.path)}:/data/${table.name}.${table.format}:ro`]),
      '--workdir', '/app',
      IMAGE,
      ...command,
    ]; // prettier-ignore
  }

  async run(sql: string, tables: TableFile[]): Promise<QueryOutcome> {
    const name = `query-pad-${randomUUID()}`;
    // `timeout` ends the process even if this worker is gone by then.
    const backstop = String(Math.ceil((LOAD_LIMIT_MS + QUERY_LIMIT_MS) / 1000) + 5);
    const command = ['timeout', '-s', 'KILL', backstop, 'node', '--max-old-space-size=256', 'child.ts'];
    const child = spawn('docker', this.containerArguments(name, tables, command), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stopped: string | null = null;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason;
      spawn('docker', ['kill', name], { stdio: 'ignore' }).on('error', () => {});
    };
    let timer = setTimeout(() => stop('The tables took too long to load.'), LOAD_LIMIT_MS);
    let output = '';
    let ready = false;
    let startedAt = 0;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (!ready && output.startsWith('ready\n')) {
        ready = true;
        startedAt = Date.now();
        output = output.slice('ready\n'.length);
        clearTimeout(timer);
        timer = setTimeout(() => stop('The query was stopped after 10 seconds.'), QUERY_LIMIT_MS);
      }
      if (output.length > MAX_RESULT_BYTES * 2.5) stop('The result is too large to show.');
    });
    let diagnostics = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (diagnostics += chunk.slice(0, 2000)));
    child.stdin.on('error', () => {});
    child.stdin.end(
      JSON.stringify({
        sql,
        tables: tables.map(({ name: table, format }) => ({
          name: table,
          format,
          file: `${table}.${format}`,
        })),
        maxRows: MAX_ROWS,
        maxBytes: MAX_RESULT_BYTES,
      }),
    );
    const code = await new Promise<number | null>((done) =>
      child.on('close', done).on('error', () => done(-1)),
    );
    clearTimeout(timer);

    const ms = ready ? Date.now() - startedAt : null;
    if (stopped) return { ok: false, error: stopped, ms };
    const line = output.trim();
    if (line) {
      const parsed = answer.safeParse(JSON.parse(line));
      if (parsed.success) return parsed.data.ok ? parsed.data : { ...parsed.data, ms };
    }
    if (ready || code === 137)
      return { ok: false, error: 'The query needed more memory than it may use.', ms };
    console.error(`sandbox failed to start (exit ${code}):`, diagnostics.trim());
    return { ok: false, error: 'The query runner could not start. Try again in a moment.', ms };
  }
}
