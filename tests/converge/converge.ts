import * as Y from 'yjs';
import { cellSource, cellsOf, createCell, type PadClient, type Socket } from '@query-pad/shared';
import { sameDocument, type Server } from '@query-pad/sync';
import { connect, MemoryOutbox, notebook, openSocket, random, until } from '../support/setup.ts';

type Random = ReturnType<typeof random>;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WORDS = ['SELECT ', 'FROM flights ', 'WHERE ', 'a', 'x', ' ', '\n', 'delay > 15 ', '🛫', 'é'];

/** A connection with delay in both directions that can be cut, losing whatever is on its way. */
class BadNetwork {
  #rng: Random;
  #live = new Set<Socket>();
  #downUntil = 0;
  cuts = 0;

  constructor(rng: Random) {
    this.#rng = rng;
  }

  cut(downMs: number) {
    this.cuts++;
    this.#downUntil = Date.now() + downMs;
    for (const socket of this.#live) socket.close();
  }

  heal() {
    this.#downUntil = 0;
  }

  open = (url: string): Socket => {
    const inner = Date.now() < this.#downUntil ? null : openSocket(url);
    let closed = false;
    const delay = this.#rng.below(15);
    const later = (work: () => void) => setTimeout(() => !closed && work(), delay);
    const outer: Socket = {
      send: (data) => void later(() => inner?.send(data)),
      close: () => {
        if (closed) return;
        closed = true;
        this.#live.delete(outer);
        inner?.close();
        const notify = outer.onclose;
        setTimeout(() => notify?.(), 0);
      },
      onopen: null,
      onmessage: null,
      onclose: null,
    };
    if (inner) {
      inner.onopen = () => void later(() => outer.onopen?.());
      inner.onmessage = (event) => void later(() => outer.onmessage?.(event));
      inner.onclose = () => outer.close();
    } else {
      setTimeout(outer.close, 5);
    }
    this.#live.add(outer);
    return outer;
  };
}

function randomEdit(doc: Y.Doc, rng: Random) {
  const cells = cellsOf(doc);
  const roll = rng.next();
  if (cells.length === 0 || (roll < 0.01 && cells.length < 12)) {
    cells.insert(rng.below(cells.length + 1), [createCell(rng.chance(0.8) ? 'sql' : 'markdown', 'new cell')]);
    return;
  }
  if (roll < 0.013 && cells.length > 3) {
    cells.delete(rng.below(cells.length), 1);
    return;
  }
  const text = cellSource(cells.get(rng.below(cells.length)));
  if (text.length > 0 && rng.chance(0.4)) {
    const at = rng.below(text.length);
    text.delete(at, Math.min(text.length - at, 1 + rng.below(6)));
  } else {
    text.insert(rng.below(text.length + 1), WORDS[rng.below(WORDS.length)]!);
  }
}

export interface ConvergeResult {
  seed: number;
  edits: number;
  cuts: number;
  restarts: number;
  savedUpdates: number;
  snapshots: number;
  seconds: number;
}

/** Several people edit one notebook over bad connections to two servers. Throws if any copy differs. */
export async function converge(
  servers: Server[],
  seed: number,
  edits: number,
  users = 5,
): Promise<ConvergeResult> {
  const started = Date.now();
  const rng = random(seed);
  const book = await notebook(servers[0]!.url);
  const share = await book.share('EDITOR');
  let restarts = 0;
  let cuts = 0;

  const sessions = Array.from({ length: users }, (_, index) => {
    const own = random(seed * 1000 + index);
    const network = new BadNetwork(own);
    const session = { own, network, outbox: new MemoryOutbox(), client: null as unknown as PadClient };
    const open = () =>
      connect({
        server: () => servers[own.below(servers.length)]!.url,
        docId: book.id,
        share,
        outbox: session.outbox,
        socket: network.open,
      });
    session.client = open();
    /** Like closing the tab at a bad moment: only what the outbox kept is left. */
    const restart = () => {
      restarts++;
      session.client.destroy();
      const kept = [...session.outbox.edits.values()];
      session.outbox = new MemoryOutbox();
      session.client = open();
      for (const edit of kept) session.client.adopt(edit.update);
    };
    return { session, restart };
  });
  await until(() => sessions.every(({ session }) => session.client.online), 'everyone to connect');

  await Promise.all(
    sessions.map(async ({ session, restart }) => {
      const { own, network } = session;
      for (let done = 0; done < edits / users;) {
        for (let burst = 1 + own.below(20); burst > 0 && done < edits / users; burst--, done++) {
          randomEdit(session.client.doc, own);
        }
        await pause(own.below(6));
        if (own.chance(0.02)) network.cut(own.chance(0.2) ? 500 + own.below(1000) : own.below(100));
        if (own.chance(0.004)) restart();
      }
      cuts += network.cuts;
      network.heal();
    }),
  );
  void rng;

  await until(
    () => sessions.every(({ session: { client } }) => client.online && !client.pendingCount),
    'all saves',
    60_000,
  );
  const { store } = servers[0]!;
  const { doc: saved, seq } = await store.load(book.id);
  await until(
    () => sessions.every(({ session: { client } }) => sameDocument(client.doc, saved)),
    `identical documents (seed ${seed})`,
    30_000,
  );

  // Loading from a snapshot must give the same document as replaying every saved edit.
  const replayed = new Y.Doc();
  for (const row of await store.updatesAfter(book.id, 0)) Y.applyUpdate(replayed, row.update);
  if (!sameDocument(replayed, saved)) throw new Error(`Snapshot and full history differ (seed ${seed})`);
  if (replayed.store.pendingStructs) throw new Error(`The saved history has a gap (seed ${seed})`);
  const { rows } = await store.pool.query(
    'SELECT count(*)::int AS n FROM doc_snapshot WHERE doc_id = $1 AND verified',
    [book.id],
  );
  sessions.forEach(({ session }) => session.client.destroy());
  return {
    seed,
    edits,
    cuts,
    restarts,
    savedUpdates: seq,
    snapshots: rows[0].n,
    seconds: (Date.now() - started) / 1000,
  };
}
