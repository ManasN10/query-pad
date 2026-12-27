import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import type { PresenceMessage } from '@query-pad/shared';
import { Room, type Connection, type RoomHooks } from './room.ts';
import type { Store } from './store.ts';

const POLL_MS = 5000;
const HEARTBEAT_MS = 10_000;
const IDLE_MS = 30_000;
const PRESENCE_TTL_MS = 30_000;

type BusMessage =
  | { type: 'saved'; from: string; docId: string; seq: number }
  | { type: 'presence'; from: string; docId: string; message: PresenceMessage };

/**
 * Holds the open rooms and connects them to the other servers. Redis only makes updates arrive
 * sooner. Every room is also compared with the database every five seconds, so a lost message or
 * a Redis outage delays updates but never loses them.
 */
export class Hub {
  readonly #id = randomUUID();
  readonly #store: Store;
  readonly #rooms = new Map<string, Promise<Room>>();
  readonly #remotePresence = new Map<string, { message: PresenceMessage; docId: string; at: number }>();
  readonly #publisher;
  readonly #subscriber;
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #faultPoint: RoomHooks['faultPoint'];

  constructor(store: Store, redisUrl: string, faultPoint?: RoomHooks['faultPoint']) {
    this.#store = store;
    this.#faultPoint = faultPoint;
    const options = {
      url: redisUrl,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: (tries: number) => Math.min(100 * 2 ** tries, 2000) },
    };
    this.#publisher = createClient(options);
    this.#subscriber = createClient(options);
    for (const client of [this.#publisher, this.#subscriber]) {
      client.on('error', () => {}); // Reconnects by itself, and polling covers the gap.
    }
  }

  start() {
    void this.#publisher.connect().catch(() => {});
    void this.#subscriber
      .connect()
      .then(() =>
        this.#subscriber.subscribe('query-pad', (raw) => this.#onBus(JSON.parse(raw) as BusMessage)),
      )
      .catch(() => {});
    this.#timers.push(setInterval(() => void this.#poll().catch(() => {}), POLL_MS));
    this.#timers.push(setInterval(() => void this.#each((room) => room.heartbeat()), HEARTBEAT_MS));
  }

  stop() {
    this.#timers.forEach(clearInterval);
    this.#publisher.destroy();
    this.#subscriber.destroy();
  }

  room(docId: string): Promise<Room> {
    let room = this.#rooms.get(docId);
    if (!room) {
      room = Room.open(docId, this.#store, {
        saved: (id, seq) => this.#send({ type: 'saved', from: this.#id, docId: id, seq }),
        faultPoint: this.#faultPoint,
      });
      this.#rooms.set(docId, room);
      room.catch(() => this.#rooms.delete(docId));
    }
    return room;
  }

  /** Show the newcomer who is already here. */
  welcome(room: Room, connection: Connection) {
    for (const other of room.connections) {
      if (other !== connection) connection.send(presenceOf(other));
    }
    for (const entry of this.#remotePresence.values()) {
      if (entry.docId === room.docId) connection.send(entry.message);
    }
  }

  presence(room: Room, connection: Connection, gone = false) {
    const message = presenceOf(connection, gone);
    for (const other of room.connections) if (other !== connection) other.send(message);
    this.#send({ type: 'presence', from: this.#id, docId: room.docId, message });
  }

  /** A run changed state. The server that started it updates the document right away. */
  async runChanged(docId: string, runId: string) {
    const room = await this.#rooms.get(docId);
    if (room?.startedRuns.has(runId)) await room.refreshRuns();
  }

  #send(message: BusMessage) {
    if (this.#publisher.isReady)
      void this.#publisher.publish('query-pad', JSON.stringify(message)).catch(() => {});
  }

  #onBus(message: BusMessage) {
    if (message.from === this.#id) return;
    if (message.type === 'presence') {
      const { from, gone } = message.message;
      if (gone) this.#remotePresence.delete(from);
      else this.#remotePresence.set(from, { message: message.message, docId: message.docId, at: Date.now() });
    }
    const pending = this.#rooms.get(message.docId);
    if (!pending) return;
    void pending
      .then((room) => {
        if (message.type === 'presence') {
          for (const connection of room.connections) connection.send(message.message);
        } else if (message.seq > room.seq) {
          return room.catchUp();
        }
      })
      .catch(() => {});
  }

  async #each(work: (room: Room) => unknown) {
    for (const pending of [...this.#rooms.values()]) {
      const room = await pending.catch(() => null);
      if (room) await work(room);
    }
  }

  async #poll() {
    const now = Date.now();
    for (const [id, entry] of this.#remotePresence) {
      if (now - entry.at > PRESENCE_TTL_MS) this.#remotePresence.delete(id);
    }
    const { pool } = this.#store;
    await pool.query(`UPDATE run SET status = 'failed', error = 'The query runner stopped before finishing.'
      WHERE (status = 'running' AND started_at < now() - interval '90 seconds')
         OR (status = 'queued' AND created_at < now() - interval '5 minutes')`);
    const { rows } = await pool.query<{ id: string; last_seq: string }>(
      'SELECT id, last_seq FROM doc WHERE id = ANY($1)',
      [[...this.#rooms.keys()]],
    );
    const latest = new Map(rows.map((row) => [row.id, Number(row.last_seq)]));
    await this.#each(async (room) => {
      if (!room.connections.size && now - room.idleSince > IDLE_MS) {
        this.#rooms.delete(room.docId);
        return;
      }
      if ((latest.get(room.docId) ?? 0) > room.seq) await room.catchUp();
      if (latest.has(room.docId)) await room.refreshRuns();
      // Someone whose access was removed must stop receiving changes too.
      for (const connection of [...room.connections]) {
        if (await this.#store.role(room.docId, connection.actor)) continue;
        connection.send({ t: 'error', code: 'forbidden' });
        room.leave(connection);
        connection.close(4403, 'forbidden');
      }
    });
  }
}

function presenceOf(connection: Connection, gone = false): PresenceMessage {
  const { id, name, color, cursor } = connection;
  return {
    t: 'presence',
    from: id,
    name,
    color,
    cursor: cursor as PresenceMessage['cursor'],
    ...(gone && { gone }),
  };
}
