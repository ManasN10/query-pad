import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { WebSocketServer } from 'ws';
import { MAX_UPDATE_BYTES } from '@query-pad/shared';
import { Tokens } from './auth.ts';
import type { Config } from './config.ts';
import { createApi, sameOrigin } from './http.ts';
import { Hub } from './hub.ts';
import { handleSocket } from './socket.ts';
import { migrate, Store } from './store.ts';

export { hashToken, Tokens } from './auth.ts';
export { readConfig, type Config } from './config.ts';
export { sameDocument, Store } from './store.ts';

export async function startServer(config: Config) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
  pool.on('error', (error) => console.error('database connection lost:', error.message));
  await migrate(pool);
  const store = new Store(pool);
  const tokens = new Tokens(config.sessionSecret);

  const { crashAt } = config;
  let batches = 0;
  const hub = new Hub(
    store,
    config.redisUrl,
    crashAt
      ? (point) => {
          if (point === crashAt.point && ++batches === crashAt.batch) process.kill(process.pid, 'SIGKILL');
        }
      : undefined,
  );
  hub.start();
  const stopListening = listenForRuns(config.databaseUrl, hub);

  const http = createServer(createApi(config, store, tokens));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_UPDATE_BYTES * 2 });
  http.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws' || !sameOrigin(request, config)) return void socket.destroy();
    sockets.handleUpgrade(request, socket, head, (client) => handleSocket(client, request, tokens, hub));
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject).listen(config.port, config.host, resolve);
  });
  const { port } = http.address() as AddressInfo;

  return {
    port,
    url: `http://${config.host}:${port}`,
    store,
    tokens,
    async stop() {
      hub.stop();
      for (const client of sockets.clients) client.terminate();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
      await stopListening();
      await pool.end();
    },
  };
}
export type Server = Awaited<ReturnType<typeof startServer>>;

/** Hears about finished queries. If this connection drops, the five-second poll still finds them. */
function listenForRuns(connectionString: string, hub: Hub) {
  let client: pg.Client | null = null;
  let stopped = false;
  const connect = async () => {
    if (stopped) return;
    const next = new pg.Client({ connectionString });
    client = next;
    let retried = false;
    const retry = () => {
      if (retried || stopped) return;
      retried = true;
      setTimeout(connect, 1000);
    };
    next.on('error', retry).on('end', retry);
    next.on('notification', ({ payload }) => {
      const [docId, runId] = (payload ?? '').split(' ');
      if (docId && runId) void hub.runChanged(docId, runId).catch(() => {});
    });
    // Losing the connection here, between connecting and listening, must not end the server.
    await next
      .connect()
      .then(() => next.query('LISTEN run_changed'))
      .catch(retry);
  };
  void connect();
  return async () => {
    stopped = true;
    await client?.end().catch(() => {});
  };
}
