/** Lists rebuilt data with sizes, then deletes it after a yes. Results and the bundled tables stay. */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const root = resolve(import.meta.dirname, '..');
const targets = {
  'data/raw': 'raw downloads for the bundled tables',
  'var/sandbox': 'the copied sandbox program',
};
const size = (path: string): number => {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) return 0;
  if (!stats.isDirectory()) return stats.size;
  return readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0);
};
const found = Object.entries(targets).filter(([path]) => size(join(root, path)) > 0);
if (!found.length) {
  console.log('Nothing to delete.');
  process.exit(0);
}
for (const [path, about] of found)
  console.log(`${(size(join(root, path)) / 1e6).toFixed(1)} MB  ${path}  (${about})`);
const prompt = createInterface({ input: process.stdin, output: process.stdout });
const answer = await prompt.question('Delete these? Type yes: ');
prompt.close();
if (answer.trim() === 'yes') {
  for (const [path] of found) rmSync(join(root, path), { recursive: true });
  console.log('Deleted.');
}
