/** Everything that has to hold before a release. Stops at the first problem. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { headlineNumbers } from './numbers.ts';

const root = resolve(import.meta.dirname, '..');
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 28 });
const step = (name: string) => console.log(`\n== ${name}`);
const fail = (message: string): never => {
  console.error(`\nNot ready: ${message}`);
  process.exit(1);
};

step('README');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
for (const [name, value] of Object.entries(headlineNumbers(root))) {
  if (!readme.includes(value)) fail(`the README does not contain "${value}" (${name} in docs/results)`);
}
const lines = readme.trimEnd().split('\n');
if (lines.at(-3) !== '## AI assistance' || !lines.at(-1)!.trim())
  fail('the last section must be the AI assistance note');

step('Secrets and personal paths in the whole history');
if (git('status', '--porcelain').trim()) fail('there are changes that are not committed');
const history = git('log', '--all', '-p', '--no-color', '--', '.', ':!pnpm-lock.yaml');
const patterns: Record<string, RegExp> = {
  'a private key': /-----BEGIN [A-Z ]*PRIVATE KEY/,
  'a GitHub token': /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}/,
  'an AWS key': /AKIA[0-9A-Z]{16}/,
  'a secret with a value': /^\+(SESSION_SECRET|GITHUB_CLIENT_SECRET)=\S/m,
  'a home folder': /\/(home|Users)\/[a-z]\w+\//,
};
for (const [name, pattern] of Object.entries(patterns)) {
  const found = pattern.exec(history);
  if (found) fail(`the history contains ${name}`);
}
if (
  git('ls-files')
    .split('\n')
    .some((file) => /(^|\/)\.env$/.test(file))
)
  fail('.env is tracked');

step('A fresh clone: setup, verify, demo');
const folder = mkdtempSync(join(tmpdir(), 'query-pad-release-'));
const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { cwd: join(folder, 'query-pad'), stdio: 'inherit' });
try {
  execFileSync('git', ['clone', '--quiet', root, join(folder, 'query-pad')], { stdio: 'inherit' });
  if (existsSync(join(folder, 'query-pad/.env'))) fail('the clone already has a .env');
  run('make', 'setup');
  run('make', 'verify');
  run('node', '--env-file=.env', 'scripts/demo.ts', '--check');
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log('\nReady to release.');
