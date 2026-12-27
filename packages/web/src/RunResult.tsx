import { useEffect, useState } from 'react';
import type { RunInfo } from '@query-pad/shared';
import { api, type ResultTable, type RunOutput } from './api.ts';

export function RunResult({
  docId,
  run,
  stale,
  share,
}: {
  docId: string;
  run: RunInfo;
  stale: boolean;
  share: string | null;
}) {
  const waiting = run.status === 'queued' || run.status === 'running';
  const [loaded, setLoaded] = useState<{ runId: string; output: RunOutput } | null>(null);

  useEffect(() => {
    if (waiting) return;
    let current = true;
    api<RunOutput>('GET', `/api/docs/${docId}/runs/${run.runId}`, undefined, share)
      .catch((error: Error): RunOutput => ({ status: 'failed', error: error.message, ms: null }))
      .then((output) => current && setLoaded({ runId: run.runId, output }));
    return () => {
      current = false;
    };
  }, [docId, run.runId, waiting, share]);

  const output = !waiting && loaded?.runId === run.runId ? loaded.output : null;
  return (
    <div className="result">
      <p className="result-line">
        {stale && (
          <strong className="stale-mark" data-testid="stale">
            Outdated: the query changed after this ran.{' '}
          </strong>
        )}
        <span data-testid="run-status">
          {waiting
            ? `Running for ${run.startedBy}`
            : output?.status === 'done'
              ? `${describe(output.result)} in ${output.ms} ms, run by ${run.startedBy}`
              : output?.status === 'failed'
                ? 'The query failed.'
                : output?.status === 'expired'
                  ? 'This result was removed after 24 hours without a view. Run the query again to see it.'
                  : 'Loading the result'}
        </span>
      </p>
      {output?.status === 'failed' && <pre className="query-error">{output.error}</pre>}
      {output?.status === 'done' && <Table table={output.result} />}
    </div>
  );
}

function describe({ rows, truncated }: ResultTable) {
  if (truncated) return `First ${rows.length.toLocaleString()} rows`;
  return `${rows.length.toLocaleString()} ${rows.length === 1 ? 'row' : 'rows'}`;
}

const ROW_HEIGHT = 28;
const VISIBLE = 14;
const MARGIN = 10;
const NUMERIC = /^(U?(TINY|SMALL|BIG|HUGE)INT|U?INTEGER|FLOAT|DOUBLE|DECIMAL)/;

/** Draws only the rows on screen, so 10,000 rows scroll smoothly. */
function Table({ table }: { table: ResultTable }) {
  const [first, setFirst] = useState(0);
  const from = Math.max(0, first - MARGIN);
  const to = Math.min(table.rows.length, first + VISIBLE + MARGIN);
  if (!table.columns.length) return null;
  return (
    <div
      className="table"
      tabIndex={0}
      role="region"
      aria-label="Query result"
      onScroll={(event) => setFirst(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <table aria-rowcount={table.rows.length}>
        <thead>
          <tr>
            {table.columns.map((column, index) => (
              <th key={index} className={NUMERIC.test(column.type) ? 'number' : ''} title={column.type}>
                {column.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {from > 0 && <tr style={{ height: from * ROW_HEIGHT }} />}
          {table.rows.slice(from, to).map((row, index) => (
            <tr key={from + index}>
              {row.map((value, column) => (
                <td key={column} className={NUMERIC.test(table.columns[column]!.type) ? 'number' : ''}>
                  {value === null ? (
                    <i>null</i>
                  ) : typeof value === 'object' ? (
                    JSON.stringify(value)
                  ) : (
                    String(value)
                  )}
                </td>
              ))}
            </tr>
          ))}
          {to < table.rows.length && <tr style={{ height: (table.rows.length - to) * ROW_HEIGHT }} />}
        </tbody>
      </table>
    </div>
  );
}
