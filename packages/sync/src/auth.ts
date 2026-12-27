import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const session = z.object({ kind: z.literal('session'), userId: z.string(), exp: z.number() });
const ticket = z.object({
  kind: z.literal('ticket'),
  docId: z.string(),
  userId: z.string().nullable(),
  linkHash: z.string().nullable(),
  name: z.string(),
  exp: z.number(),
});
export type Session = z.infer<typeof session>;
export type Ticket = z.infer<typeof ticket>;

const SESSION_MS = 30 * 24 * 3600_000;
const TICKET_MS = 60_000;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

/** Signs and checks the two kinds of token: the session cookie and the short-lived socket ticket. */
export class Tokens {
  #secret: string;

  constructor(secret: string) {
    this.#secret = secret;
  }

  #mac(body: string) {
    return createHmac('sha256', this.#secret).update(body).digest();
  }

  #sign(payload: Session | Ticket) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.#mac(body).toString('base64url')}`;
  }

  #open(token: string): unknown {
    const [body, mac] = token.split('.');
    if (!body || !mac) return null;
    const given = Buffer.from(mac, 'base64url');
    const expected = this.#mac(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as { exp?: number };
    return typeof payload.exp === 'number' && payload.exp > Date.now() ? payload : null;
  }

  session(userId: string, ttl = SESSION_MS) {
    return this.#sign({ kind: 'session', userId, exp: Date.now() + ttl });
  }

  ticket(data: Omit<Ticket, 'kind' | 'exp'>, ttl = TICKET_MS) {
    return this.#sign({ kind: 'ticket', ...data, exp: Date.now() + ttl });
  }

  readSession(token: string): Session | null {
    return session.safeParse(this.#open(token)).data ?? null;
  }

  readTicket(token: string): Ticket | null {
    return ticket.safeParse(this.#open(token)).data ?? null;
  }
}
