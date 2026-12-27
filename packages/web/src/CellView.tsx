import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { PostgreSQL, sql } from '@codemirror/lang-sql';
import { EditorState, Prec } from '@codemirror/state';
import { drawSelection, EditorView, keymap, lineNumbers } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { closeBrackets } from '@codemirror/autocomplete';
import { tags } from '@lezer/highlight';
import MarkdownIt from 'markdown-it';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { cellId, cellSource, cellType, isStale, runsOf, type Cell, type RunInfo } from '@query-pad/shared';
import { RunResult } from './RunResult.tsx';
import type { Session } from './session.ts';

/** HTML in the text is shown as text, so a notebook can't carry a script. */
const renderer = new MarkdownIt({ html: false, linkify: true });

const highlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.keyword, class: 'tok-keyword' },
    { tag: [tags.string, tags.special(tags.string)], class: 'tok-string' },
    { tag: [tags.number, tags.bool, tags.null], class: 'tok-number' },
    { tag: tags.comment, class: 'tok-comment' },
    { tag: tags.typeName, class: 'tok-type' },
    { tag: tags.heading, class: 'tok-heading' },
  ]),
);

interface Props {
  cell: Cell;
  docId: string;
  session: Session;
  editable: boolean;
  onDelete: () => void;
}

export function CellView({ cell, docId, session, editable, onDelete }: Props) {
  const id = cellId(cell);
  const isSql = cellType(cell) === 'sql';
  const text = cellSource(cell);
  const source = useSyncExternalStore(
    useCallback(
      (changed) => {
        text.observe(changed);
        return () => text.unobserve(changed);
      },
      [text],
    ),
    () => text.toString(),
  );
  const run = useRun(session, id);
  const stale = run ? isStale(run, source) : false;
  const [editing, setEditing] = useState(!source);
  const state = !isSql ? 'text' : !run ? 'idle' : stale ? 'stale' : run.status;
  const start = useCallback(() => session.client.run(id), [session, id]);

  return (
    <section
      className={`cell ${state}`}
      data-testid="cell"
      data-state={state}
      aria-label={isSql ? 'SQL cell' : 'Text cell'}
    >
      {isSql || editing ? (
        <Editor
          cell={cell}
          session={session}
          editable={editable}
          onRun={isSql ? start : () => setEditing(false)}
        />
      ) : (
        <div
          className="rendered"
          onDoubleClick={() => editable && setEditing(true)}
          dangerouslySetInnerHTML={{ __html: renderer.render(source || '*Empty text cell*') }}
        />
      )}
      {editable && (
        <div className="actions">
          {isSql ? (
            <button className="button primary" onClick={start} title="Ctrl or Cmd + Enter">
              Run
            </button>
          ) : (
            <button className="button" onClick={() => setEditing(!editing)}>
              {editing ? 'Show text' : 'Edit'}
            </button>
          )}
          <button className="link danger" onClick={onDelete}>
            Delete cell
          </button>
        </div>
      )}
      {isSql && run && <RunResult docId={docId} run={run} stale={stale} share={session.share} />}
    </section>
  );
}

function useRun(session: Session, id: string): RunInfo | undefined {
  const runs = runsOf(session.doc);
  return useSyncExternalStore(
    useCallback(
      (changed) => {
        runs.observe(changed);
        return () => runs.unobserve(changed);
      },
      [runs],
    ),
    () => runs.get(id),
  );
}

function Editor({
  cell,
  session,
  editable,
  onRun,
}: {
  cell: Cell;
  session: Session;
  editable: boolean;
  onRun: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const run = useRef(onRun);
  useEffect(() => {
    run.current = onRun;
  }, [onRun]);

  useEffect(() => {
    const text = cellSource(cell);
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          Prec.highest(
            keymap.of([
              {
                key: 'Mod-Enter',
                run: () => {
                  run.current();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...yUndoManagerKeymap, ...defaultKeymap, indentWithTab]),
          cellType(cell) === 'sql'
            ? [sql({ dialect: PostgreSQL }), lineNumbers(), closeBrackets()]
            : markdown(),
          highlight,
          drawSelection(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': cellType(cell) === 'sql' ? 'SQL' : 'Text' }),
          EditorState.readOnly.of(!editable),
          EditorView.editable.of(editable),
          yCollab(text, session.presence.awareness, { undoManager: session.undo }),
        ],
      }),
    });
    return () => view.destroy();
  }, [cell, session, editable]);

  return <div className="editor" ref={host} />;
}
