import { afterAll, beforeAll, expect, test } from 'vitest';
import { testEnvironment, type TestEnvironment } from '../support/setup.ts';

let environment: TestEnvironment;
beforeAll(async () => void (environment = await testEnvironment()));
afterAll(() => environment.close());

test('stopping a server right after it starts leaves no unhandled error', async () => {
  const errors: unknown[] = [];
  const note = (error: unknown) => errors.push(error);
  process.on('unhandledRejection', note);
  for (let round = 0; round < 15; round++) {
    const server = await environment.server();
    await new Promise((done) => setTimeout(done, round));
    await server.stop();
  }
  await new Promise((done) => setTimeout(done, 100));
  process.off('unhandledRejection', note);
  expect(errors).toEqual([]);
});
