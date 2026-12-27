import * as Y from 'yjs';
import { digest } from 'lib0/hash/sha256';
import { toHexString } from 'lib0/buffer';

export type CellType = 'sql' | 'markdown';
export type RunStatus = 'queued' | 'running' | 'done' | 'failed';

/** What everybody sees about the latest run of a cell. Result rows are never stored here. */
export interface RunInfo {
  runId: string;
  status: RunStatus;
  startedBy: string;
  sourceHash: string;
}

export type Cell = Y.Map<unknown>;

export const cellsOf = (doc: Y.Doc) => doc.getArray<Cell>('cells');
export const runsOf = (doc: Y.Doc) => doc.getMap<RunInfo>('runs');

export const cellId = (cell: Cell) => cell.get('id') as string;
export const cellType = (cell: Cell) => cell.get('type') as CellType;
export const cellSource = (cell: Cell) => cell.get('source') as Y.Text;

export function createCell(type: CellType, source = '', id: string = crypto.randomUUID()): Cell {
  const cell = new Y.Map<unknown>();
  cell.set('id', id);
  cell.set('type', type);
  cell.set('source', new Y.Text(source));
  return cell;
}

export function findCell(doc: Y.Doc, id: string): Cell | undefined {
  return cellsOf(doc)
    .toArray()
    .find((cell) => cellId(cell) === id);
}

/** Hash of the trimmed text, so spaces around a query never make its result look outdated. */
export function sourceHash(source: string): string {
  return toHexString(digest(new TextEncoder().encode(source.trim())));
}

export function isStale(run: RunInfo, source: string): boolean {
  return run.sourceHash !== sourceHash(source);
}
