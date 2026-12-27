import { startWorker } from '@query-pad/runner';
import { testEnvironment } from '../tests/support/setup.ts';

/** Two sync servers and a query runner on one database, for the whole browser run. */
export default async function start() {
  const environment = await testEnvironment();
  const [one, two] = [await environment.server(), await environment.server()];
  const worker = await startWorker({ databaseUrl: environment.databaseUrl, dataDir: environment.dataDir });
  process.env.SERVER_ONE = one.url;
  process.env.SERVER_TWO = two.url;
  return async () => {
    await worker.stop();
    await environment.close();
  };
}
