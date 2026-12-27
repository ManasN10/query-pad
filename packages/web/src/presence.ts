import { Awareness } from 'y-protocols/awareness';
import type { PadClient, PresenceMessage } from '@query-pad/shared';

export interface Visitor {
  id: string;
  name: string;
  color: string;
}

const REPEAT_MS = 10_000;
const SEND_EVERY_MS = 60;

/**
 * Feeds the editor's cursor plugin. The plugin reads other people's cursors from an Awareness
 * object, and this class fills that object from the server's presence messages.
 */
export class Presence {
  readonly awareness: Awareness;
  #client: PadClient;
  #ids = new Map<string, number>();
  #nextId = 1;
  #listeners = new Set<() => void>();
  #visitors: Visitor[] = [];
  #timer: ReturnType<typeof setInterval>;
  #sending: ReturnType<typeof setTimeout> | undefined;

  constructor(client: PadClient) {
    this.#client = client;
    this.awareness = new Awareness(client.doc);
    this.awareness.setLocalState({});
    this.awareness.on('update', (_changes: unknown, origin: unknown) => {
      if (origin === 'local') this.#sendSoon();
      this.#refresh();
    });
    client.on('presence', (message) => this.#receive(message));
    client.on('state', () => {
      if (!client.online) this.#clear();
    });
    client.on('synced', () => this.#sendSoon());
    this.#timer = setInterval(() => this.#sendSoon(), REPEAT_MS);
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  visitors = () => this.#visitors;

  destroy() {
    clearInterval(this.#timer);
    clearTimeout(this.#sending);
    this.awareness.destroy();
  }

  #sendSoon() {
    this.#sending ??= setTimeout(() => {
      this.#sending = undefined;
      const cursor = (this.awareness.getLocalState()?.cursor ?? null) as Parameters<
        PadClient['sendCursor']
      >[0];
      this.#client.sendCursor(cursor && JSON.parse(JSON.stringify(cursor)));
    }, SEND_EVERY_MS);
  }

  #receive(message: PresenceMessage) {
    const known = this.#ids.get(message.from);
    const id = known ?? this.#nextId++;
    const changes = { added: [] as number[], updated: [] as number[], removed: [] as number[] };
    if (message.gone) {
      if (known === undefined) return;
      this.#ids.delete(message.from);
      this.awareness.states.delete(id);
      this.awareness.meta.delete(id);
      changes.removed.push(id);
    } else {
      this.#ids.set(message.from, id);
      const user = { name: message.name, color: message.color, colorLight: `${message.color}33` };
      this.awareness.states.set(id, { user, cursor: message.cursor, id: message.from });
      this.awareness.meta.set(id, { clock: 0, lastUpdated: Date.now() });
      changes[known === undefined ? 'added' : 'updated'].push(id);
    }
    this.awareness.emit('change', [changes, 'server']);
    this.awareness.emit('update', [changes, 'server']);
  }

  #clear() {
    const removed = [...this.#ids.values()];
    if (!removed.length) return;
    for (const id of removed) {
      this.awareness.states.delete(id);
      this.awareness.meta.delete(id);
    }
    this.#ids.clear();
    this.awareness.emit('change', [{ added: [], updated: [], removed }, 'server']);
    this.#refresh();
  }

  #refresh() {
    this.#visitors = [...this.awareness.getStates().entries()]
      .filter(([id]) => id !== this.awareness.clientID)
      .map(([, state]) => ({ id: state.id as string, ...(state.user as { name: string; color: string }) }));
    this.#listeners.forEach((listener) => listener());
  }
}
