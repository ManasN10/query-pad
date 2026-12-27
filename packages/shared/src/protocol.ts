import { fromBase64, toBase64 } from 'lib0/buffer';
import { z } from 'zod';

/** Largest single edit the server accepts, in bytes before encoding. */
export const MAX_UPDATE_BYTES = 1_000_000;

const bytes = z
  .string()
  .max(MAX_UPDATE_BYTES * 2)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);
const id = z.string().min(1).max(64);

const cursor = z
  .object({ anchor: z.unknown(), head: z.unknown() })
  .nullable()
  .refine((value) => JSON.stringify(value).length < 2000, 'cursor is too large');

export const clientMessage = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    token: z.string().max(4000),
    docId: id,
    clientId: id,
    stateVector: bytes,
  }),
  z.object({ t: z.literal('edit'), clientSeq: z.number().int().positive(), update: bytes }),
  z.object({ t: z.literal('presence'), cursor }),
  z.object({ t: z.literal('run'), cellId: id }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

export const errorCode = z.enum([
  'unauthorized',
  'forbidden',
  'bad_message',
  'bad_update',
  'storage_unavailable',
  'run_rejected',
]);
export type ErrorCode = z.infer<typeof errorCode>;

export const role = z.enum(['OWNER', 'EDITOR', 'VIEWER']);
export type Role = z.infer<typeof role>;

export const serverMessage = z.discriminatedUnion('t', [
  /** `role` is present on the first reply after `hello`. An empty `updates` list is a heartbeat. */
  z.object({
    t: z.literal('sync'),
    updates: z.array(z.string()),
    seq: z.number().int(),
    role: role.optional(),
  }),
  z.object({ t: z.literal('ack'), clientSeq: z.number().int(), seq: z.number().int() }),
  z.object({
    t: z.literal('presence'),
    from: z.string(),
    name: z.string(),
    color: z.string(),
    cursor,
    gone: z.boolean().optional(),
  }),
  z.object({ t: z.literal('error'), code: errorCode, clientSeq: z.number().int().optional() }),
]);
export type ServerMessage = z.infer<typeof serverMessage>;

export const encodeBytes = (value: Uint8Array) => toBase64(value);
export const decodeBytes = (value: string) => fromBase64(value);

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    return clientMessage.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
