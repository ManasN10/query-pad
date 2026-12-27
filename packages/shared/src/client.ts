import * as Y from 'yjs';
import {
  decodeBytes,
  encodeBytes,
  serverMessage,
  type ClientMessage,
  type ErrorCode,
  type Role,
  type ServerMessage,
} from './protocol.ts';

export interface PendingEdit {
  clientSeq: number;
  update: Uint8Array;
}

/** Where unconfirmed edits wait. The browser uses IndexedDB, and tests use memory. */
export interface Outbox {
  put(edit: PendingEdit): Promise<void>;
  remove(clientSeq: number): Promise<void>;
}

/** The part of a WebSocket the client needs, so tests can put a bad network in between. */
export interface Socket {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
}

export type SaveState = 'saved' | 'saving' | 'not-saved';
export type PresenceMessage = Extract<ServerMessage, { t: 'presence' }>;

export interface PadClientOptions {
  docId: string;
  doc: Y.Doc;
  getToken: () => Promise<string>;
  openSocket: () => Socket;
  outbox?: Outbox;
  clientId?: string;
  /** Longest wait between reconnection attempts. */
  maxRetryMs?: number;
}

interface Events {
  state: () => void;
  presence: (message: PresenceMessage) => void;
  error: (code: ErrorCode) => void;
  /** The server refused an edit, so this copy has to be thrown away and loaded again. */
  rejected: () => void;
  synced: () => void;
  ack: (clientSeq: number) => void;
}

const SILENCE_LIMIT_MS = 25_000;
const ACK_LIMIT_MS = 10_000;

/**
 * Keeps one Y.Doc in step with the server. An edit stays pending until the server has saved it
 * and said so. After a reconnect, everything still pending is sent again with its original
 * number, and the server ignores the ones it already has.
 */
export class PadClient {
  readonly clientId: string;
  readonly doc: Y.Doc;
  role: Role | null = null;
  online = false;

  #options: PadClientOptions;
  #socket: Socket | null = null;
  #pending = new Map<number, PendingEdit>();
  #nextSeq = 1;
  #stopped = false;
  #attempts = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #watchdog: ReturnType<typeof setInterval> | undefined;
  #lastHeard = 0;
  #waitingSince = 0;
  #listeners: { [K in keyof Events]: Set<Events[K]> } = {
    state: new Set(),
    presence: new Set(),
    error: new Set(),
    rejected: new Set(),
    synced: new Set(),
    ack: new Set(),
  };

  constructor(options: PadClientOptions) {
    this.#options = options;
    this.doc = options.doc;
    this.clientId = options.clientId ?? crypto.randomUUID();
    this.doc.on('update', this.#onLocalUpdate);
  }

  on<K extends keyof Events>(event: K, listener: Events[K]): () => void {
    this.#listeners[event].add(listener);
    return () => this.#listeners[event].delete(listener);
  }

  #emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>) {
    for (const listener of this.#listeners[event])
      (listener as (...a: Parameters<Events[K]>) => void)(...args);
  }

  get pendingCount() {
    return this.#pending.size;
  }

  get saveState(): SaveState {
    if (this.#pending.size === 0) return 'saved';
    return this.online ? 'saving' : 'not-saved';
  }

  start() {
    this.#stopped = false;
    this.#watchdog = setInterval(this.#checkConnection, 2000);
    void this.#connect();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#retryTimer);
    clearInterval(this.#watchdog);
    this.#drop(this.#socket);
  }

  destroy() {
    this.stop();
    this.doc.off('update', this.#onLocalUpdate);
  }

  /** Drop the connection now and open a new one, for example when the browser says it's back online. */
  reconnect() {
    this.#attempts = 0;
    if (this.#socket) this.#drop(this.#socket);
    else this.#scheduleRetry();
  }

  run(cellId: string) {
    this.#send({ t: 'run', cellId });
  }

  sendCursor(cursor: { anchor: unknown; head: unknown } | null) {
    this.#send({ t: 'presence', cursor });
  }

  /** Queue changes made before this client existed, such as edits an earlier tab never got confirmed. */
  adopt(update: Uint8Array) {
    Y.applyUpdate(this.doc, update, this);
    this.#enqueue(update);
  }

  #onLocalUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== this && origin !== 'cache') this.#enqueue(update);
  };

  #enqueue(update: Uint8Array) {
    const edit = { clientSeq: this.#nextSeq++, update };
    if (this.#pending.size === 0) this.#waitingSince = Date.now();
    this.#pending.set(edit.clientSeq, edit);
    void this.#options.outbox?.put(edit);
    this.#sendEdit(edit);
    this.#emit('state');
  }

  #sendEdit(edit: PendingEdit) {
    this.#send({ t: 'edit', clientSeq: edit.clientSeq, update: encodeBytes(edit.update) });
  }

  #send(message: ClientMessage) {
    if (this.online) this.#socket?.send(JSON.stringify(message));
  }

  async #connect() {
    let token: string;
    try {
      token = await this.#options.getToken();
    } catch {
      this.#scheduleRetry();
      return;
    }
    if (this.#stopped || this.#socket) return;
    const socket = this.#options.openSocket();
    this.#socket = socket;
    this.#lastHeard = Date.now();
    socket.onopen = () => {
      const hello: ClientMessage = {
        t: 'hello',
        token,
        docId: this.#options.docId,
        clientId: this.clientId,
        stateVector: encodeBytes(Y.encodeStateVector(this.doc)),
      };
      socket.send(JSON.stringify(hello));
    };
    socket.onmessage = (event) => {
      if (socket === this.#socket) this.#receive(String(event.data));
    };
    socket.onclose = () => this.#drop(socket);
  }

  #receive(raw: string) {
    this.#lastHeard = Date.now();
    const message = serverMessage.parse(JSON.parse(raw));
    switch (message.t) {
      case 'sync':
        for (const update of message.updates) Y.applyUpdate(this.doc, decodeBytes(update), this);
        if (message.role) {
          this.role = message.role;
          this.online = true;
          this.#attempts = 0;
          this.#waitingSince = Date.now();
          for (const edit of this.#pending.values()) this.#sendEdit(edit);
          this.#emit('synced');
          this.#emit('state');
        }
        break;
      case 'ack':
        if (this.#pending.delete(message.clientSeq)) {
          this.#waitingSince = Date.now();
          void this.#options.outbox?.remove(message.clientSeq);
          this.#emit('ack', message.clientSeq);
          this.#emit('state');
        }
        break;
      case 'presence':
        this.#emit('presence', message);
        break;
      case 'error':
        this.#emit('error', message.code);
        if (message.clientSeq !== undefined && message.code !== 'storage_unavailable') this.#emit('rejected');
        break;
    }
  }

  #checkConnection = () => {
    if (!this.#socket) return;
    const now = Date.now();
    const silent = now - this.#lastHeard > SILENCE_LIMIT_MS;
    const stuck = this.online && this.#pending.size > 0 && now - this.#waitingSince > ACK_LIMIT_MS;
    if (silent || stuck) this.#drop(this.#socket);
  };

  #drop(socket: Socket | null) {
    if (!socket || socket !== this.#socket) return;
    this.#socket = null;
    this.online = false;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    this.#emit('state');
    this.#scheduleRetry();
  }

  #scheduleRetry() {
    if (this.#stopped) return;
    clearTimeout(this.#retryTimer);
    const ceiling = Math.min(this.#options.maxRetryMs ?? 5000, 200 * 2 ** this.#attempts++);
    this.#retryTimer = setTimeout(() => void this.#connect(), ceiling * (0.5 + Math.random() / 2));
  }
}
