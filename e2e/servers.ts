import { testEnvironment } from '../tests/support/setup.ts';

/** Two sync servers on one database, for the whole browser run. */
export default async function start() {
  const environment = await testEnvironment();
  const [one, two] = [await environment.server(), await environment.server()];
  process.env.SERVER_ONE = one.url;
  process.env.SERVER_TWO = two.url;
  return () => environment.close();
}
