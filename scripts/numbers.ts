import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Converge {
  passed: number;
  failed: number;
  edits: number;
  cuts: number;
}
interface Crash {
  kills: number;
  editsConfirmed: number;
  lost: number;
}
interface Attack {
  attacks: number;
  problems: string[];
}
interface Load {
  results: {
    users: number;
    confirmedMs: { p50: number; p95: number };
    seenMs: { p50: number; p95: number };
  }[];
}

/** The numbers the README quotes, written the way they must appear there. */
export function headlineNumbers(root: string): Record<string, string> {
  const read = <T>(name: string) =>
    JSON.parse(readFileSync(join(root, `docs/results/${name}.json`), 'utf8')) as T;
  const n = (value: number) => value.toLocaleString('en-US');
  const converge = read<Converge>('converge');
  const crash = read<Crash>('crash');
  const attack = read<Attack>('attack');
  const load = read<Load>('load').results;
  return {
    'merge runs': `${converge.passed} of ${converge.passed + converge.failed}`,
    'merge edits': `${n(converge.edits)} edits`,
    'merge disconnects': `${n(converge.cuts)} cut connections`,
    'crash edits lost': `${crash.lost} of ${n(crash.editsConfirmed)} confirmed edits`,
    'crash kills': `${crash.kills} server kills`,
    attacks: `${attack.attacks - attack.problems.length} of ${attack.attacks} attacks`,
    ...Object.fromEntries(
      load.map(({ users, confirmedMs, seenMs }) => [
        `latency at ${users} users`,
        `| ${users} | ${confirmedMs.p50} ms | ${confirmedMs.p95} ms | ${seenMs.p50} ms | ${seenMs.p95} ms |`,
      ]),
    ),
  };
}

if (import.meta.main) console.log(headlineNumbers(join(import.meta.dirname, '..')));
