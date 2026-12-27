import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { cellsOf, createCell, isStale, sourceHash } from '@query-pad/shared';
import { sameDocument } from '@query-pad/sync';

const run = { runId: 'r', status: 'done', startedBy: 'Ada', sourceHash: sourceHash('SELECT 1') } as const;

describe('outdated results', () => {
  test('changing the text marks a result, and restoring it clears the mark', () => {
    expect(isStale(run, 'SELECT 1')).toBe(false);
    expect(isStale(run, 'SELECT 2')).toBe(true);
    expect(isStale(run, 'SELECT 1')).toBe(false);
  });
  test('spaces around the query do not count, spaces inside do', () => {
    expect(isStale(run, '\n  SELECT 1  \n')).toBe(false);
    expect(isStale(run, 'SELECT  1')).toBe(true);
  });
});

test('documents that differ in one character are not the same', () => {
  const one = new Y.Doc();
  cellsOf(one).push([createCell('sql', 'SELECT 1')]);
  const two = new Y.Doc();
  Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
  expect(sameDocument(one, two)).toBe(true);
  (cellsOf(two).get(0).get('source') as Y.Text).insert(8, '0');
  expect(sameDocument(one, two)).toBe(false);
});
