import * as Y from 'yjs';
import type { Outbox, PadClient, PendingEdit } from '@query-pad/shared';

/**
 * Local storage for one notebook in one tab.
 *
 * `outbox` holds every edit the server hasn't confirmed. `copy` holds the last known document, so
 * a notebook opens with its content before the connection is up. The copy is written only after the
 * outbox has caught up, so anything in it is either on the server or still waiting to be sent.
 */
const DB_NAME = 'query-pad';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('outbox');
      request.result.createObjectStore('copy');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}

function value<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const lockName = (clientId: string) => `query-pad:${clientId}`;

export class LocalStore implements Outbox {
  readonly #db: IDBDatabase;
  readonly #docId: string;
  readonly #clientId: string;
  #writes: Promise<unknown> = Promise.resolve();
  #saveTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(db: IDBDatabase, docId: string, clientId: string) {
    this.#db = db;
    this.#docId = docId;
    this.#clientId = clientId;
  }

  static async open(docId: string, clientId: string) {
    // Held until the tab closes. Another tab takes over an outbox only if nobody holds its lock.
    void navigator.locks.request(lockName(clientId), () => new Promise(() => {}));
    return new LocalStore(await openDatabase(), docId, clientId);
  }

  #key(clientSeq: number) {
    return [this.#docId, this.#clientId, clientSeq];
  }

  put(edit: PendingEdit) {
    const transaction = this.#db.transaction('outbox', 'readwrite', { durability: 'strict' });
    transaction.objectStore('outbox').put(edit.update, this.#key(edit.clientSeq));
    return this.#track(done(transaction));
  }

  remove(clientSeq: number) {
    const transaction = this.#db.transaction('outbox', 'readwrite');
    transaction.objectStore('outbox').delete(this.#key(clientSeq));
    return this.#track(done(transaction));
  }

  #track(write: Promise<void>) {
    this.#writes = Promise.all([this.#writes, write]).catch((error) =>
      console.error('local save failed', error),
    );
    return write;
  }

  async loadInto(doc: Y.Doc) {
    const copy = await value<Uint8Array | undefined>(
      this.#db.transaction('copy').objectStore('copy').get(this.#docId),
    );
    if (copy) Y.applyUpdate(doc, copy, 'cache');
  }

  /** Send edits that a closed or crashed tab never got confirmed. */
  async adoptAbandoned(client: PadClient) {
    const held = new Set((await navigator.locks.query()).held?.map((lock) => lock.name));
    const range = IDBKeyRange.bound([this.#docId], [this.#docId, []]);
    const store = this.#db.transaction('outbox').objectStore('outbox');
    const [keys, updates] = await Promise.all([
      value(store.getAllKeys(range)) as Promise<unknown> as Promise<[string, string, number][]>,
      value<Uint8Array[]>(store.getAll(range)),
    ]);
    const abandoned = keys
      .map((key, index) => ({ key, update: updates[index]! }))
      .filter(({ key }) => key[1] !== this.#clientId && !held.has(lockName(key[1])));
    if (!abandoned.length) return;
    for (const { update } of abandoned) client.adopt(update);
    // The edits are in this tab's outbox before they leave the old one.
    await this.#writes;
    const transaction = this.#db.transaction('outbox', 'readwrite');
    for (const { key } of abandoned) transaction.objectStore('outbox').delete(key);
    await done(transaction);
  }

  saveCopySoon(doc: Y.Doc) {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(async () => {
      const state = Y.encodeStateAsUpdate(doc);
      await this.#writes;
      this.#db.transaction('copy', 'readwrite').objectStore('copy').put(state, this.#docId);
    }, 800);
  }

  /** Forget everything stored for this notebook, after the server refused an edit or removed access. */
  async clear() {
    clearTimeout(this.#saveTimer);
    await this.#writes;
    const transaction = this.#db.transaction(['outbox', 'copy'], 'readwrite');
    transaction.objectStore('copy').delete(this.#docId);
    transaction
      .objectStore('outbox')
      .delete(IDBKeyRange.bound([this.#docId, this.#clientId], [this.#docId, this.#clientId, []]));
    await done(transaction);
  }
}
