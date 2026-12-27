import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as Y from 'yjs';
import { z } from 'zod';
import { cellsOf, createCell, type Role } from '@query-pad/shared';
import { hashToken, newToken, type Tokens } from './auth.ts';
import type { Config } from './config.ts';
import type { Actor, Store } from './store.ts';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 10;
const RESULT_TTL = "interval '24 hours'";

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Context {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  params: string[];
  userId: string | null;
}
type Handler = (context: Context) => Promise<unknown>;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const name = z.string().trim().min(1).max(60);
const title = z.string().trim().min(1).max(120);

function cookie(request: IncomingMessage, key: string) {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === key) return part.slice(at + 1).trim();
  }
  return null;
}

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 100_000) throw new HttpError(413, 'That request is too large.');
  }
  try {
    return schema.parse(JSON.parse(text || '{}'));
  } catch {
    throw new HttpError(400, 'That request was not valid.');
  }
}

export function createApi(config: Config, store: Store, tokens: Tokens) {
  const { pool } = store;
  const secure = config.publicUrl?.startsWith('https:') ? '; Secure' : '';
  const setCookie = (response: ServerResponse, key: string, value: string, maxAge: number) =>
    response.appendHeader(
      'Set-Cookie',
      `${key}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`,
    );
  const signIn = (response: ServerResponse, userId: string) =>
    setCookie(response, 'pad_session', tokens.session(userId), 30 * 24 * 3600);

  const requireUser = ({ userId }: Context) => {
    if (!userId) throw new HttpError(401, 'Sign in first.');
    return userId;
  };

  /** The caller's role, from their account, from the share link in the header, or from both. */
  async function access({ request, params, userId }: Context, ...allowed: Role[]) {
    const share = request.headers['x-share-token'];
    const actor: Actor = { userId, linkHash: typeof share === 'string' && share ? hashToken(share) : null };
    const role = await store.role(params[0]!, actor);
    if (!role) throw new HttpError(404, "This notebook doesn't exist, or you don't have access to it.");
    if (allowed.length && !allowed.includes(role))
      throw new HttpError(403, "Your access doesn't allow that.");
    return { actor, role, docId: params[0]! };
  }

  const routes: [method: string, pattern: RegExp, handler: Handler][] = [
    [
      'GET',
      /^\/api\/me$/,
      async ({ userId }) => {
        const { rows } = await pool.query('SELECT id, name FROM app_user WHERE id = $1', [userId]);
        return { user: rows[0] ?? null, devLogin: config.allowDevLogin, github: Boolean(config.github) };
      },
    ],
    [
      'POST',
      /^\/api\/dev-login$/,
      async ({ request, response }) => {
        if (!config.allowDevLogin) throw new HttpError(404, 'Not found.');
        const input = await body(request, z.object({ name }));
        const id = `dev:${input.name.toLowerCase()}`;
        await pool.query('INSERT INTO app_user (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          id,
          input.name,
        ]);
        signIn(response, id);
        return { id, name: input.name };
      },
    ],
    [
      'POST',
      /^\/api\/logout$/,
      async ({ response }) => {
        setCookie(response, 'pad_session', '', 0);
        return {};
      },
    ],
    [
      'GET',
      /^\/auth\/github$/,
      async ({ response }) => {
        if (!config.github) throw new HttpError(404, 'GitHub sign-in is not set up.');
        const state = newToken();
        setCookie(response, 'pad_oauth', state, 600);
        const query = new URLSearchParams({ client_id: config.github.clientId, state });
        if (config.publicUrl)
          query.set('redirect_uri', new URL('/auth/github/callback', config.publicUrl).href);
        response.writeHead(302, { Location: `${config.github.site}/login/oauth/authorize?${query}` }).end();
      },
    ],
    [
      'GET',
      /^\/auth\/github\/callback$/,
      async ({ request, response, url }) => {
        if (!config.github) throw new HttpError(404, 'GitHub sign-in is not set up.');
        const state = cookie(request, 'pad_oauth');
        const code = url.searchParams.get('code');
        if (!code || !state || state !== url.searchParams.get('state')) {
          throw new HttpError(400, 'That sign-in link is no longer valid. Try again.');
        }
        const exchange = await fetch(`${config.github.site}/login/oauth/access_token`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: config.github.clientId,
            client_secret: config.github.clientSecret,
            code,
          }),
        });
        const token = z.object({ access_token: z.string() }).safeParse(await exchange.json());
        if (!token.success) throw new HttpError(502, 'GitHub did not accept that sign-in. Try again.');
        const reply = await fetch(`${config.github.api}/user`, {
          headers: { Authorization: `Bearer ${token.data.access_token}`, 'User-Agent': 'query-pad' },
        });
        const user = z.object({ id: z.number(), login: z.string() }).parse(await reply.json());
        await pool.query(
          'INSERT INTO app_user (id, name, github_id) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET name = $2',
          [`github:${user.id}`, user.login, user.id],
        );
        setCookie(response, 'pad_oauth', '', 0);
        signIn(response, `github:${user.id}`);
        response.writeHead(302, { Location: '/' }).end();
      },
    ],
    [
      'GET',
      /^\/api\/docs$/,
      async (context) => {
        const { rows } = await pool.query(
          `SELECT d.id, d.title, m.role, d.created_at AS "createdAt"
           FROM doc_member m JOIN doc d ON d.id = m.doc_id WHERE m.user_id = $1 ORDER BY d.created_at DESC`,
          [requireUser(context)],
        );
        return rows;
      },
    ],
    [
      'POST',
      /^\/api\/docs$/,
      async (context) => {
        const userId = requireUser(context);
        const input = await body(context.request, z.object({ title }));
        const id = randomUUID();
        await pool.query(
          `WITH created AS (INSERT INTO doc (id, title, owner_id) VALUES ($1, $2, $3) RETURNING id, owner_id)
           INSERT INTO doc_member (doc_id, user_id, role) SELECT id, owner_id, 'OWNER' FROM created`,
          [id, input.title, userId],
        );
        const starter = new Y.Doc();
        cellsOf(starter).push([
          createCell(
            'sql',
            'SELECT origin, count(*) AS flights\nFROM flights\nGROUP BY origin\nORDER BY flights DESC',
          ),
        ]);
        const update = Y.encodeStateAsUpdate(starter);
        await store.append(
          id,
          [{ clientId: 'server:create', clientSeq: 1, userId: null, linkHash: null, update }],
          true,
        );
        return { id };
      },
    ],
    [
      'GET',
      /^\/api\/docs\/([\w-]+)$/,
      async (context) => {
        const { docId, role } = await access(context);
        const { rows } = await pool.query('SELECT id, title FROM doc WHERE id = $1', [docId]);
        return { ...rows[0], role };
      },
    ],
    [
      'PATCH',
      /^\/api\/docs\/([\w-]+)$/,
      async (context) => {
        const { docId } = await access(context, 'OWNER', 'EDITOR');
        const input = await body(context.request, z.object({ title }));
        await pool.query('UPDATE doc SET title = $2 WHERE id = $1', [docId, input.title]);
        return { title: input.title };
      },
    ],
    [
      'DELETE',
      /^\/api\/docs\/([\w-]+)$/,
      async (context) => {
        const { docId } = await access(context, 'OWNER');
        const { rows } = await pool.query<{ result_path: string }>(
          'SELECT result_path FROM run WHERE doc_id = $1 AND result_path IS NOT NULL',
          [docId],
        );
        await pool.query('DELETE FROM doc WHERE id = $1', [docId]);
        await rm(join(config.dataDir, 'uploads', docId), { recursive: true, force: true });
        for (const row of rows) await rm(join(config.dataDir, row.result_path), { force: true });
        return {};
      },
    ],
    [
      'POST',
      /^\/api\/docs\/([\w-]+)\/ticket$/,
      async (context) => {
        const { docId, actor, role } = await access(context);
        const input = await body(context.request, z.object({ name: name.optional() }));
        const { rows } = await pool.query<{ name: string }>('SELECT name FROM app_user WHERE id = $1', [
          actor.userId,
        ]);
        return {
          role,
          token: tokens.ticket({ docId, ...actor, name: rows[0]?.name ?? input.name ?? 'Guest' }),
        };
      },
    ],
    [
      'POST',
      /^\/api\/docs\/([\w-]+)\/share$/,
      async (context) => {
        const { docId } = await access(context, 'OWNER');
        const input = await body(
          context.request,
          z.object({ role: z.enum(['EDITOR', 'VIEWER']), days: z.number().int().min(1).max(90).default(7) }),
        );
        const token = newToken();
        await pool.query("INSERT INTO share_link VALUES ($1, $2, $3, now() + $4 * interval '1 day')", [
          hashToken(token),
          docId,
          input.role,
          input.days,
        ]);
        return { path: `/d/${docId}#share=${token}`, days: input.days };
      },
    ],
    [
      'DELETE',
      /^\/api\/docs\/([\w-]+)\/share$/,
      async (context) => {
        const { docId } = await access(context, 'OWNER');
        const { rowCount } = await pool.query('DELETE FROM share_link WHERE doc_id = $1', [docId]);
        return { removed: rowCount };
      },
    ],
    [
      'GET',
      /^\/api\/docs\/([\w-]+)\/files$/,
      async (context) => {
        const { docId } = await access(context);
        const { rows } = await pool.query(
          'SELECT id, table_name AS "table", format, bytes::float8 AS bytes FROM doc_file WHERE doc_id = $1 ORDER BY created_at',
          [docId],
        );
        return rows;
      },
    ],
    ['POST', /^\/api\/docs\/([\w-]+)\/files$/, upload],
    [
      'GET',
      /^\/api\/docs\/([\w-]+)\/runs\/([\w-]+)$/,
      async (context) => {
        const { docId } = await access(context);
        const { rows } = await pool.query(
          `UPDATE run SET expires_at = CASE WHEN result_path IS NULL THEN expires_at ELSE now() + ${RESULT_TTL} END
           WHERE id = $1 AND doc_id = $2 RETURNING status, error, rows, ms, result_path`,
          [context.params[1], docId],
        );
        const run = rows[0];
        if (!run) throw new HttpError(404, 'That run no longer exists.');
        if (run.status !== 'done') return { status: run.status, error: run.error, ms: run.ms };
        if (!run.result_path) return { status: 'expired' };
        const { response } = context;
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.write(`{"status":"done","ms":${Number(run.ms)},"result":`);
        for await (const chunk of createReadStream(join(config.dataDir, run.result_path)))
          response.write(chunk);
        response.end('}');
      },
    ],
  ];

  /** Stores the bytes without looking inside. Only the sandboxed runner ever parses an upload. */
  async function upload(context: Context) {
    const { docId } = await access(context, 'OWNER', 'EDITOR');
    const fileName = context.url.searchParams.get('name') ?? '';
    const format = extname(fileName).slice(1).toLowerCase();
    if (format !== 'csv' && format !== 'parquet') throw new HttpError(400, 'Upload a CSV or Parquet file.');
    if (Number(context.request.headers['content-length']) > MAX_FILE_BYTES) {
      throw new HttpError(413, 'Files can be up to 50 MB.');
    }
    const base = fileName
      .slice(0, -format.length - 1)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40);
    const table = /^[a-z]/.test(base) ? base : `t_${base || 'upload'}`;
    const { rows } = await pool.query<{ table_name: string }>(
      'SELECT table_name FROM doc_file WHERE doc_id = $1',
      [docId],
    );
    if (rows.length >= MAX_FILES) throw new HttpError(400, `A notebook can hold ${MAX_FILES} files.`);
    const taken = new Set(['flights', 'weather', ...rows.map((row) => row.table_name)]);
    let tableName = table;
    for (let n = 2; taken.has(tableName); n++) tableName = `${table}_${n}`;

    const id = randomUUID();
    const path = join('uploads', docId, `${id}.${format}`);
    const target = join(config.dataDir, path);
    await mkdir(join(config.dataDir, 'uploads', docId), { recursive: true });
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > MAX_FILE_BYTES ? new HttpError(413, 'Files can be up to 50 MB.') : null, chunk);
      },
    });
    try {
      await pipeline(context.request, limit, createWriteStream(target));
      await pool.query(
        'INSERT INTO doc_file (id, doc_id, table_name, format, bytes, path) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, docId, tableName, format, bytes, path],
      );
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
    return { id, table: tableName, format, bytes };
  }

  async function serveApp({ request, response, url }: Context) {
    const wanted = normalize(join(config.webDir, decodeURIComponent(url.pathname)));
    let file = wanted;
    const inside = wanted.startsWith(config.webDir + sep);
    if (!inside || !extname(wanted) || !(await stat(wanted).catch(() => null))?.isFile()) {
      if (url.pathname.startsWith('/assets/')) throw new HttpError(404, 'Not found.');
      file = join(config.webDir, 'index.html');
    }
    if (!(await stat(file).catch(() => null))) throw new HttpError(404, 'The web app has not been built.');
    response.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': url.pathname.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (request.method === 'HEAD') return void response.end();
    await pipeline(createReadStream(file), response);
  }

  return async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method !== 'GET' && request.method !== 'HEAD' && !sameOrigin(request, config)) {
        throw new HttpError(403, 'Requests from other sites are not allowed.');
      }
      const session = tokens.readSession(cookie(request, 'pad_session') ?? '');
      for (const [method, pattern, handler] of routes) {
        const match = method === request.method && pattern.exec(url.pathname);
        if (!match) continue;
        const params = match.slice(1);
        const result = await handler({ request, response, url, params, userId: session?.userId ?? null });
        if (!response.headersSent) {
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          response.end(JSON.stringify(result));
        }
        return;
      }
      if (url.pathname.startsWith('/api/') || request.method !== 'GET')
        throw new HttpError(404, 'Not found.');
      await serveApp({ request, response, url, params: [], userId: null });
    } catch (error) {
      if (response.headersSent) return void response.destroy();
      const known = error instanceof HttpError;
      if (!known) console.error('request failed:', (error as Error).message);
      response.writeHead(known ? error.status : 500, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      response.end(JSON.stringify({ error: known ? error.message : 'Something went wrong on the server.' }));
    }
  };
}

/** Browsers send Origin, so another website can't use someone's session. Other clients don't have one. */
export function sameOrigin(request: IncomingMessage, config: Config) {
  const { origin } = request.headers;
  if (!origin) return true;
  if (config.publicUrl && origin === new URL(config.publicUrl).origin) return true;
  return URL.canParse(origin) && new URL(origin).host === request.headers.host;
}
