import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import * as Y from 'yjs';
import type { Role } from '@query-pad/shared';

/** Who is behind a connection: a signed-in user, a share link, or both. */
export interface Actor {
  userId: string | null;
  linkHash: string | null;
}

export interface NewUpdate extends Actor {
  clientId: string;
  clientSeq: number;
  update: Uint8Array;
}

export interface AppendResult {
  seq: number;
  status: 'new' | 'duplicate' | 'forbidden';
}

export interface StoredUpdate {
  seq: number;
  update: Uint8Array;
}

const SNAPSHOT_EVERY = 500;
const MIGRATIONS = resolve(import.meta.dirname, '../../../db/migrations');

/** Same history, same deletions and same visible content. */
export function sameDocument(a: Y.Doc, b: Y.Doc) {
  const content = (doc: Y.Doc) =>
    JSON.stringify([doc.getArray('cells').toJSON(), doc.getMap('runs').toJSON()]);
  return Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b)) && content(a) === content(b);
}

export async function migrate(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(223)');
    await client.query('CREATE TABLE IF NOT EXISTS migration (name text PRIMARY KEY)');
    for (const name of (await readdir(MIGRATIONS)).sort()) {
      const { rowCount } = await client.query('SELECT 1 FROM migration WHERE name = $1', [name]);
      if (rowCount) continue;
      await client.query(await readFile(resolve(MIGRATIONS, name), 'utf8'));
      await client.query('INSERT INTO migration VALUES ($1)', [name]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export class Store {
  readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async role(docId: string, actor: Actor): Promise<Role | null> {
    const { rows } = await this.pool.query<{ role: Role | null }>('SELECT doc_role($1, $2, $3) AS role', [
      docId,
      actor.userId,
      actor.linkHash,
    ]);
    return rows[0]?.role ?? null;
  }

  /** Saves edits in order. When this resolves, they are committed. */
  async append(docId: string, updates: NewUpdate[], trusted = false): Promise<AppendResult[]> {
    const { rows } = await this.pool.query<{ seq: string | null; status: AppendResult['status'] }>({
      name: 'append',
      text: 'SELECT seq, status FROM append_updates($1, $2, $3, $4, $5, $6, $7) ORDER BY idx',
      values: [
        docId,
        updates.map((u) => u.clientId),
        updates.map((u) => u.clientSeq),
        updates.map((u) => u.userId),
        updates.map((u) => u.linkHash),
        updates.map((u) => Buffer.from(u.update)),
        trusted,
      ],
    });
    return rows.map((row) => ({ seq: Number(row.seq ?? 0), status: row.status }));
  }

  async updatesAfter(docId: string, seq: number, upTo?: number): Promise<StoredUpdate[]> {
    const { rows } = await this.pool.query<{ seq: string; update: Buffer }>(
      'SELECT seq, update FROM doc_update WHERE doc_id = $1 AND seq > $2 AND ($3::bigint IS NULL OR seq <= $3) ORDER BY seq',
      [docId, seq, upTo ?? null],
    );
    return rows.map((row) => ({ seq: Number(row.seq), update: row.update }));
  }

  /** Newest verified snapshot plus everything saved after it. */
  async load(docId: string, upTo?: number): Promise<{ doc: Y.Doc; seq: number }> {
    const doc = new Y.Doc();
    const { rows } = await this.pool.query<{ seq: string; state: Buffer }>(
      `SELECT seq, state FROM doc_snapshot
       WHERE doc_id = $1 AND verified AND ($2::bigint IS NULL OR seq <= $2) ORDER BY seq DESC LIMIT 1`,
      [docId, upTo ?? null],
    );
    let seq = 0;
    if (rows[0]) {
      Y.applyUpdate(doc, rows[0].state);
      seq = Number(rows[0].seq);
    }
    const updates = await this.updatesAfter(docId, seq, upTo);
    doc.transact(() => {
      for (const row of updates) Y.applyUpdate(doc, row.update);
    });
    return { doc, seq: updates.at(-1)?.seq ?? seq };
  }

  static snapshotDue(before: number, after: number) {
    return Math.floor(after / SNAPSHOT_EVERY) > Math.floor(before / SNAPSHOT_EVERY);
  }

  /**
   * Writes a snapshot, reads it back, and compares it with a copy rebuilt from the saved updates.
   * It is used for loading only once the two match.
   */
  async snapshot(docId: string, seq: number): Promise<boolean> {
    const { doc: rebuilt } = await this.load(docId, seq);
    await this.pool.query(
      'INSERT INTO doc_snapshot (doc_id, seq, state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [docId, seq, Buffer.from(Y.encodeStateAsUpdate(rebuilt))],
    );
    const { rows } = await this.pool.query<{ state: Buffer }>(
      'SELECT state FROM doc_snapshot WHERE doc_id = $1 AND seq = $2',
      [docId, seq],
    );
    if (!rows[0]) return false;
    const copy = new Y.Doc();
    Y.applyUpdate(copy, rows[0].state);
    const same = sameDocument(copy, rebuilt);
    await this.pool.query(
      same
        ? 'UPDATE doc_snapshot SET verified = true WHERE doc_id = $1 AND seq = $2'
        : 'DELETE FROM doc_snapshot WHERE doc_id = $1 AND seq = $2 AND NOT verified',
      [docId, seq],
    );
    return same;
  }
}
