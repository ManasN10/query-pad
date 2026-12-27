import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import {
  cellSource,
  cellType,
  encodeBytes,
  findCell,
  runsOf,
  sourceHash,
  type ErrorCode,
  type RunInfo,
  type RunStatus,
  type ServerMessage,
} from '@query-pad/shared';
import { Store, type Actor, type StoredUpdate } from './store.ts';

export interface Connection {
  readonly id: string;
  readonly actor: Actor;
  readonly clientId: string;
  readonly name: string;
  readonly color: string;
  closed: boolean;
  cursor: unknown;
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}

/** The places in the save path where a crash could hurt. */
export type FaultPoint = 'before-save' | 'after-save' | 'after-ack';

export interface RoomHooks {
  /** Called after updates are saved, so other servers can fetch them. */
  saved(docId: string, seq: number): void;
  /** Crash tests stop the process here. */
  faultPoint?(point: FaultPoint): void;
}

type Edit = { kind: 'edit'; connection: Connection; clientSeq: number; update: Uint8Array };
type Task = { kind: 'task'; work: () => Promise<void> };

const MAX_BATCH = 200;
const MAX_ACTIVE_RUNS = 4;
const MAX_SQL_LENGTH = 100_000;

/**
 * One open document on this server. Everything that touches the document goes through a single
 * queue, so edits are saved, confirmed and sent on in one fixed order.
 */
export class Room {
  readonly docId: string;
  readonly connections = new Set<Connection>();
  readonly startedRuns = new Set<string>();
  idleSince = Date.now();
  seq: number;

  #doc: Y.Doc;
  #store: Store;
  #hooks: RoomHooks;
  #queue: (Edit | Task)[] = [];
  #busy = false;

  private constructor(docId: string, store: Store, hooks: RoomHooks, doc: Y.Doc, seq: number) {
    this.docId = docId;
    this.#store = store;
    this.#hooks = hooks;
    this.#doc = doc;
    this.seq = seq;
  }

  static async open(docId: string, store: Store, hooks: RoomHooks) {
    const { doc, seq } = await store.load(docId);
    return new Room(docId, store, hooks, doc, seq);
  }

  join(connection: Connection, stateVector: Uint8Array) {
    return this.#task(async () => {
      const role = await this.#store.role(this.docId, connection.actor);
      if (!role) return this.#refuse(connection, 'forbidden');
      if (connection.closed) return;
      this.connections.add(connection);
      connection.send({
        t: 'sync',
        updates: [encodeBytes(Y.encodeStateAsUpdate(this.#doc, stateVector))],
        seq: this.seq,
        role,
      });
    });
  }

  leave(connection: Connection) {
    connection.closed = true;
    this.connections.delete(connection);
    this.idleSince = Date.now();
  }

  edit(connection: Connection, clientSeq: number, update: Uint8Array) {
    try {
      Y.decodeUpdate(update);
    } catch {
      return this.#refuse(connection, 'bad_update', clientSeq);
    }
    this.#queue.push({ kind: 'edit', connection, clientSeq, update });
    void this.#drain();
  }

  /** Fetch whatever other servers saved since the last update this one has seen. */
  catchUp() {
    return this.#task(() => this.#catchUp());
  }

  run(connection: Connection, cellId: string) {
    return this.#task(async () => {
      if (connection.closed) return;
      const role = await this.#store.role(this.docId, connection.actor);
      if (role !== 'OWNER' && role !== 'EDITOR') return connection.send({ t: 'error', code: 'forbidden' });
      const cell = findCell(this.#doc, cellId);
      const source = cell && cellType(cell) === 'sql' ? cellSource(cell).toString() : '';
      if (!source.trim() || source.length > MAX_SQL_LENGTH) {
        return connection.send({ t: 'error', code: 'run_rejected' });
      }
      const run: RunInfo = {
        runId: randomUUID(),
        status: 'queued',
        startedBy: connection.name,
        sourceHash: sourceHash(source),
      };
      const { rowCount } = await this.#store.pool.query(
        `INSERT INTO run (id, doc_id, cell_id, sql, source_hash)
         SELECT $1, $2, $3, $4, $5
         WHERE (SELECT count(*) FROM run WHERE doc_id = $2 AND status IN ('queued', 'running')) < $6`,
        [run.runId, this.docId, cellId, source, run.sourceHash, MAX_ACTIVE_RUNS],
      );
      if (!rowCount) return connection.send({ t: 'error', code: 'run_rejected' });
      this.startedRuns.add(run.runId);
      await this.#serverEdit((doc) => runsOf(doc).set(cellId, run));
      await this.#store.pool.query("SELECT pg_notify('run_queued', '')");
    });
  }

  /** Copy finished run states from the database into the document. */
  refreshRuns() {
    return this.#task(async () => {
      const waiting = [...runsOf(this.#doc)].filter(
        ([, run]) => run.status === 'queued' || run.status === 'running',
      );
      if (!waiting.length) return;
      const { rows } = await this.#store.pool.query<{ id: string; status: RunStatus }>(
        "SELECT id, status FROM run WHERE id = ANY($1) AND status IN ('done', 'failed')",
        [waiting.map(([, run]) => run.runId)],
      );
      const finished = new Map(rows.map((row) => [row.id, row.status]));
      if (!finished.size) return;
      await this.#serverEdit((doc) => {
        for (const [cellId, run] of waiting) {
          const status = finished.get(run.runId);
          if (status) runsOf(doc).set(cellId, { ...run, status });
        }
      });
      for (const id of finished.keys()) this.startedRuns.delete(id);
    });
  }

  heartbeat() {
    for (const connection of this.connections) connection.send({ t: 'sync', updates: [], seq: this.seq });
  }

  #refuse(connection: Connection, code: ErrorCode, clientSeq?: number) {
    connection.send({ t: 'error', code, clientSeq });
    this.leave(connection);
    connection.close(code === 'storage_unavailable' ? 1013 : 4403, code);
  }

  #task(work: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ kind: 'task', work: () => work().then(resolve, reject) });
      void this.#drain();
    });
  }

  async #drain() {
    if (this.#busy) return;
    this.#busy = true;
    while (this.#queue.length) {
      if (this.#queue[0]!.kind === 'task') {
        await (this.#queue.shift() as Task).work();
        continue;
      }
      let count = 1;
      while (count < MAX_BATCH && this.#queue[count]?.kind === 'edit') count++;
      // Once a connection has closed or failed, its later edits must not be saved without the
      // earlier ones. The client sends all of them again when it reconnects.
      const batch = (this.#queue.splice(0, count) as Edit[]).filter((edit) => !edit.connection.closed);
      if (batch.length) await this.#saveEdits(batch);
    }
    this.#busy = false;
  }

  async #saveEdits(batch: Edit[]) {
    let results;
    this.#hooks.faultPoint?.('before-save');
    try {
      results = await this.#store.append(
        this.docId,
        batch.map((edit) => ({ ...edit.connection.actor, ...edit, clientId: edit.connection.clientId })),
      );
    } catch (error) {
      console.error(`save failed for ${this.docId}:`, (error as Error).message);
      for (const connection of new Set(batch.map((edit) => edit.connection))) {
        this.#refuse(connection, 'storage_unavailable');
      }
      return;
    }
    this.#hooks.faultPoint?.('after-save');
    const saved: (StoredUpdate & { from: Connection })[] = [];
    batch.forEach((edit, index) => {
      const result = results[index]!;
      if (result.status === 'forbidden') {
        if (!edit.connection.closed) this.#refuse(edit.connection, 'forbidden', edit.clientSeq);
        return;
      }
      edit.connection.send({ t: 'ack', clientSeq: edit.clientSeq, seq: result.seq });
      if (result.status === 'new')
        saved.push({ seq: result.seq, update: edit.update, from: edit.connection });
    });
    this.#hooks.faultPoint?.('after-ack');
    await this.#publish(saved);
  }

  /** Changes made by the server itself follow the same rule: saved first, then shown. */
  async #serverEdit(change: (doc: Y.Doc) => void) {
    const draft = new Y.Doc();
    Y.applyUpdate(draft, Y.encodeStateAsUpdate(this.#doc));
    change(draft);
    const update = Y.encodeStateAsUpdate(draft, Y.encodeStateVector(this.#doc));
    draft.destroy();
    const entry = { clientId: `server:${randomUUID()}`, clientSeq: 1, userId: null, linkHash: null, update };
    const [result] = await this.#store.append(this.docId, [entry], true);
    if (result?.status === 'new') await this.#publish([{ seq: result.seq, update }]);
  }

  async #publish(saved: (StoredUpdate & { from?: Connection })[]) {
    if (!saved.length) return;
    const before = this.seq;
    if (saved[0]!.seq === before + 1) {
      this.#apply(saved);
    } else {
      // Another server saved something in between. Read the rows so the order stays the same.
      await this.#catchUp().catch((error: Error) => console.error('catch-up failed:', error.message));
    }
    const last = saved.at(-1)!.seq;
    this.#hooks.saved(this.docId, last);
    if (Store.snapshotDue(saved[0]!.seq - 1, last)) {
      this.#store
        .snapshot(this.docId, last)
        .then((same) => same || console.error(`snapshot ${this.docId}@${last} did not match and was removed`))
        .catch((error: Error) => console.error('snapshot failed:', error.message));
    }
  }

  async #catchUp() {
    const rows = await this.#store.updatesAfter(this.docId, this.seq);
    if (rows.length) this.#apply(rows);
  }

  #apply(rows: (StoredUpdate & { from?: Connection })[]) {
    this.#doc.transact(() => {
      for (const row of rows) Y.applyUpdate(this.#doc, row.update);
    });
    this.seq = rows.at(-1)!.seq;
    const encoded = rows.map((row) => ({ from: row.from, text: encodeBytes(row.update) }));
    for (const connection of this.connections) {
      const updates = encoded.filter((row) => row.from !== connection).map((row) => row.text);
      if (updates.length) connection.send({ t: 'sync', updates, seq: this.seq });
    }
  }
}
