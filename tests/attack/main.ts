import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { bundledTables, Sandbox, type TableFile } from '@query-pad/runner';
import { attacks } from './attacks.ts';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const folder = await mkdtemp(join(tmpdir(), 'query-pad-attack-'));
const sandbox = await Sandbox.prepare(folder);
const tables: TableFile[] = [];
for (const table of bundledTables) tables.push(table);

const problems: string[] = [];
const outcomes: { group: string; name: string; blocked: boolean; answer: string; ms: number }[] = [];
const report = (group: string, name: string, blocked: boolean, answer: string, ms = 0) => {
  outcomes.push({ group, name, blocked, answer: answer.split('\n')[0]!.slice(0, 160), ms });
  console.log(`${blocked ? 'blocked' : 'NOT BLOCKED'}  ${group}: ${name}${blocked ? '' : `\n    ${answer}`}`);
  if (!blocked) problems.push(name);
};

// 1. Attacks written in SQL.
const queue = [...attacks];
await Promise.all(
  [1, 2].map(async () => {
    for (let attack = queue.shift(); attack; attack = queue.shift()) {
      const started = Date.now();
      const outcome = await sandbox.run(attack.sql, tables);
      const blocked = !outcome.ok && attack.message.test(outcome.error);
      report(
        attack.group,
        attack.name,
        blocked,
        outcome.ok ? `returned ${outcome.rows} rows` : outcome.error,
        Date.now() - started,
      );
    }
  }),
);

// 2. What code could do if it escaped from DuckDB. The container alone has to stop it.
const probe = `
  const fs = require('fs'), net = require('net');
  const tries = {
    'write to the program folder': () => fs.writeFileSync('/app/x', 'x'),
    'write to the data folder': () => fs.writeFileSync('/data/x', 'x'),
    'write to /tmp': () => fs.writeFileSync('/tmp/x', 'x'),
    'read the password hashes': () => fs.readFileSync('/etc/shadow'),
    'find the Docker socket': () => fs.statSync('/var/run/docker.sock'),
    'become root': () => process.setuid(0),
  };
  const open = Object.entries(tries).filter(([, run]) => { try { run(); return true; } catch { return false; } }).map(([name]) => name);
  const secrets = Object.keys(process.env).filter((key) => !['PATH', 'HOME', 'HOSTNAME', 'NODE_VERSION', 'YARN_VERSION', 'PWD'].includes(key));
  if (secrets.length) open.push('environment: ' + secrets);
  const names = Object.keys(require('os').networkInterfaces()).filter((name) => name !== 'lo');
  if (names.length) open.push('network interfaces: ' + names);
  net.connect(443, '1.1.1.1').on('connect', () => { open.push('connect to the internet'); finish(); }).on('error', finish);
  function finish() { console.log(JSON.stringify(open)); process.exit(); }
`;
const direct = spawnSync(
  'docker',
  sandbox.containerArguments(`query-pad-probe-${process.pid}`, tables, ['node', '-e', probe]),
  {
    encoding: 'utf8',
  },
);
report(
  'container',
  'write, read secrets, use the network or gain rights',
  direct.stdout.trim() === '[]',
  direct.stdout + direct.stderr,
);

// 3. The sandbox must still do its job, including right after an attack.
const normal = await sandbox.run(
  'SELECT origin, count(*) AS n FROM flights GROUP BY ALL ORDER BY n DESC LIMIT 3',
  tables,
);
if (!normal.ok || normal.rows !== 3) problems.push(`an ordinary query failed: ${JSON.stringify(normal)}`);
const long = await sandbox.run('SELECT a.origin FROM flights a, flights b', tables);
if (!long.ok || long.rows !== 10_000 || !JSON.parse(long.result).truncated)
  problems.push('the row limit is not applied');

const left = spawnSync('docker', ['ps', '-q', '--filter', 'label=query-pad=query'], {
  encoding: 'utf8',
}).stdout.trim();
if (left && !process.env.ALLOW_OTHER_QUERIES) problems.push('a container was left running');
await rm(folder, { recursive: true, force: true });

console.log(
  problems.length ? `\nProblems: ${problems.join('; ')}` : `\nAll ${outcomes.length} attacks were blocked.`,
);
if (values.out) {
  await mkdir('docs/results', { recursive: true });
  const summary = { date: new Date().toISOString(), attacks: outcomes.length, problems, outcomes };
  await writeFile(values.out, JSON.stringify(summary, null, 2) + '\n');
}
process.exit(problems.length ? 1 : 0);
