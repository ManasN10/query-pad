import { resolve } from 'node:path';
import { startWorker } from './worker.ts';

const worker = await startWorker({
  databaseUrl: process.env.DATABASE_URL || 'postgres://pad:pad@127.0.0.1:22310/pad',
  dataDir: resolve(process.env.DATA_DIR || resolve(import.meta.dirname, '../../../var')),
});
console.log('The query runner is waiting for work');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void worker.stop().then(() => process.exit(0)));
}
