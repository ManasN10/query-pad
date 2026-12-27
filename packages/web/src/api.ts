import type { Role } from '@query-pad/shared';

export interface User {
  id: string;
  name: string;
}
export interface Me {
  user: User | null;
  devLogin: boolean;
  github: boolean;
}
export interface DocSummary {
  id: string;
  title: string;
  role: Role;
  createdAt: string;
}
export interface DataFile {
  id: string;
  table: string;
  format: string;
  bytes: number;
}
export interface ResultTable {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  truncated: boolean;
}
export type RunOutput =
  | { status: 'done'; ms: number; result: ResultTable }
  | { status: 'failed'; error: string; ms: number | null }
  | { status: 'expired' | 'queued' | 'running' };

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Remembers the share link for a notebook, so a reload keeps working. */
export const shareToken = {
  read(docId: string) {
    const inLink = /[#&]share=([\w-]+)/.exec(location.hash)?.[1];
    if (inLink) localStorage.setItem(`share:${docId}`, inLink);
    return inLink ?? localStorage.getItem(`share:${docId}`);
  },
};

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  share?: string | null,
): Promise<T> {
  const raw = body instanceof Blob;
  const response = await fetch(path, {
    method,
    headers: share ? { 'x-share-token': share } : {},
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const reply = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new ApiError(response.status, reply.error ?? 'Something went wrong.');
  return reply;
}
