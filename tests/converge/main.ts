import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { testEnvironment } from '../support/setup.ts';
import { converge, type ConvergeResult } from './converge.ts';

const { values } = parseArgs({
  options: {
    seeds: { type: 'string', default: '100' },
    from: { type: 'string', default: '1' },
    edits: { type: 'string', default: '10000' },
    parallel: { type: 'string', default: '3' },
    out: { type: 'string' },
  },
});
const first = Number(values.from);
const seeds = Array.from({ length: Number(values.seeds) }, (_, index) => first + index);
const environment = await testEnvironment();
const servers = [await environment.server(), await environment.server()];
const results: ConvergeResult[] = [];
const failures: { seed: number; error: string }[] = [];

await Promise.all(
  Array.from({ length: Number(values.parallel) }, async () => {
    for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
      try {
        const result = await converge(servers, seed, Number(values.edits));
        results.push(result);
        console.log(
          `seed ${seed}: identical. ${result.edits} edits, ${result.cuts} cuts, ${result.restarts} restarts, ${result.seconds.toFixed(1)}s`,
        );
      } catch (error) {
        failures.push({ seed, error: (error as Error).message });
        console.error(`seed ${seed}: FAILED. ${(error as Error).message}`);
      }
    }
  }),
);
await environment.close();

const total = (key: 'edits' | 'cuts' | 'restarts' | 'snapshots') =>
  results.reduce((sum, r) => sum + r[key], 0);
const summary = {
  passed: results.length,
  failed: failures.length,
  editsPerSeed: Number(values.edits),
  users: 5,
  servers: 2,
  edits: total('edits'),
  cuts: total('cuts'),
  restarts: total('restarts'),
  verifiedSnapshots: total('snapshots'),
  failures,
};
console.log(JSON.stringify(summary, null, 2));
if (values.out) {
  await mkdir('docs/results', { recursive: true });
  await writeFile(values.out, JSON.stringify({ date: new Date().toISOString(), ...summary }, null, 2) + '\n');
}
process.exit(failures.length ? 1 : 0);
