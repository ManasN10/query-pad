import * as Y from 'yjs';
import { PadClient, type Role, type Socket } from '@query-pad/shared';
import { api, ApiError, shareToken, type Me } from './api.ts';
import { LocalStore } from './offline.ts';
import { Presence } from './presence.ts';

export interface Session {
  doc: Y.Doc;
  client: PadClient;
  presence: Presence;
  undo: Y.UndoManager;
  share: string | null;
  title: string;
  role: Role;
}

function openSocket(): Socket {
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  return socket as unknown as Socket;
}

/** Who is about to join. Guests are asked for a name before anything connects. */
export async function lookUp(docId: string) {
  const share = shareToken.read(docId);
  const [me, info] = await Promise.all([
    api<Me>('GET', '/api/me'),
    api<{ title: string; role: Role }>('GET', `/api/docs/${docId}`, undefined, share),
  ]);
  return { ...info, share, name: me.user?.name ?? localStorage.getItem('guest-name') };
}

export async function openSession(
  docId: string,
  info: Awaited<ReturnType<typeof lookUp>> & { name: string },
  onProblem: (message: string) => void,
): Promise<Session> {
  const { share } = info;
  const doc = new Y.Doc();
  const clientId = crypto.randomUUID();
  const local = await LocalStore.open(docId, clientId);
  await local.loadInto(doc);

  const stopWith = async (message: string) => {
    client.destroy();
    await local.clear();
    onProblem(message);
  };
  const client = new PadClient({
    docId,
    doc,
    clientId,
    outbox: local,
    openSocket,
    async getToken() {
      try {
        const path = `/api/docs/${docId}/ticket`;
        return (await api<{ token: string }>('POST', path, { name: info.name }, share)).token;
      } catch (problem) {
        if (problem instanceof ApiError && problem.status === 404) void stopWith(problem.message);
        throw problem;
      }
    },
  });
  const adopt = () => void local.adoptAbandoned(client).catch((error) => console.error(error));
  await local.adoptAbandoned(client);
  client.on('synced', adopt);
  client.on(
    'rejected',
    () => void stopWith("Your last change couldn't be saved, because your access changed."),
  );
  doc.on('update', () => local.saveCopySoon(doc));
  window.addEventListener('online', () => client.reconnect());
  window.addEventListener('offline', () => client.reconnect());
  window.addEventListener('beforeunload', (event) => {
    if (client.pendingCount) event.preventDefault();
  });
  client.start();

  const undo = new Y.UndoManager(doc.getArray('cells'));
  return { doc, client, presence: new Presence(client), undo, share, title: info.title, role: info.role };
}
