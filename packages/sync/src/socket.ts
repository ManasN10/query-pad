import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { decodeBytes, MAX_UPDATE_BYTES, parseClientMessage, type ServerMessage } from '@query-pad/shared';
import type { Tokens } from './auth.ts';
import type { Hub } from './hub.ts';
import type { Connection, Room } from './room.ts';

const HELLO_LIMIT_MS = 10_000;
const PING_MS = 15_000;
/** A client this far behind is cut off. It reconnects and asks for only what it misses. */
const MAX_BUFFERED_BYTES = 16_000_000;
const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f', '#b45309', '#0e7490'];

export function handleSocket(socket: WebSocket, _request: IncomingMessage, tokens: Tokens, hub: Hub) {
  let room: Room | null = null;
  let connection: Connection | null = null;
  let greeted = false;
  let alive = true;

  const send = (message: ServerMessage) => {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return socket.terminate();
    socket.send(JSON.stringify(message));
  };
  const reject = (code: 'unauthorized' | 'bad_message') => {
    send({ t: 'error', code });
    socket.close(code === 'unauthorized' ? 4401 : 4400, code);
  };

  const helloTimer = setTimeout(() => !greeted && reject('unauthorized'), HELLO_LIMIT_MS);
  const pingTimer = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    socket.ping();
  }, PING_MS);
  socket.on('pong', () => (alive = true));
  socket.on('error', () => socket.terminate());

  socket.on('message', (raw) => {
    const message = parseClientMessage(raw.toString());
    if (!message) return reject('bad_message');
    if (message.t === 'hello') {
      if (greeted) return reject('bad_message');
      greeted = true;
      const ticket = tokens.readTicket(message.token);
      if (!ticket || ticket.docId !== message.docId) return reject('unauthorized');
      void join(ticket, message.clientId, decodeBytes(message.stateVector));
      return;
    }
    // Nothing is read or written before the server has checked who is there.
    if (!greeted) return reject('unauthorized');
    if (!room || !connection || connection.closed) return;
    if (message.t === 'edit') {
      const update = decodeBytes(message.update);
      if (update.length > MAX_UPDATE_BYTES) return reject('bad_message');
      room.edit(connection, message.clientSeq, update);
    } else if (message.t === 'run') {
      room.run(connection, message.cellId).catch(() => send({ t: 'error', code: 'storage_unavailable' }));
    } else {
      connection.cursor = message.cursor;
      hub.presence(room, connection);
    }
  });

  socket.on('close', () => {
    clearTimeout(helloTimer);
    clearInterval(pingTimer);
    if (!connection) return;
    const joined = room?.connections.has(connection);
    room?.leave(connection);
    if (room && joined) hub.presence(room, connection, true);
  });

  async function join(
    ticket: NonNullable<ReturnType<Tokens['readTicket']>>,
    clientId: string,
    vector: Uint8Array,
  ) {
    const id = randomUUID();
    const joining: Connection = {
      id,
      actor: { userId: ticket.userId, linkHash: ticket.linkHash },
      clientId,
      name: ticket.name,
      color: COLORS[parseInt(id.slice(0, 4), 16) % COLORS.length]!,
      closed: false,
      cursor: null,
      send,
      close: (code, reason) => socket.close(code, reason),
    };
    connection = joining;
    try {
      const opened = await hub.room(ticket.docId);
      room = opened;
      if (socket.readyState !== socket.OPEN) return;
      await opened.join(joining, vector);
      if (joining.closed) return;
      hub.welcome(opened, joining);
      hub.presence(opened, joining);
    } catch (error) {
      console.error('join failed:', (error as Error).message);
      send({ t: 'error', code: 'storage_unavailable' });
      socket.close(1013, 'storage_unavailable');
    }
  }
}
