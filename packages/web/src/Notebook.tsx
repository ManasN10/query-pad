import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { cellId, cellsOf, createCell, type CellType, type ErrorCode } from '@query-pad/shared';
import { api, type DataFile } from './api.ts';
import { CellView } from './CellView.tsx';
import { lookUp, openSession, type Session } from './session.ts';

type Found = Awaited<ReturnType<typeof lookUp>>;

export function Notebook({ docId }: { docId: string }) {
  const [found, setFound] = useState<Found | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [problem, setProblem] = useState('');
  const joining = useRef(false);

  const join = useCallback(
    async (info: Found, name: string) => {
      if (joining.current) return;
      joining.current = true;
      document.title = `${info.title} · Query Pad`;
      setSession(await openSession(docId, { ...info, name }, setProblem));
    },
    [docId],
  );

  useEffect(() => {
    lookUp(docId)
      .then((info) => {
        setFound(info);
        if (info.name) void join(info, info.name);
      })
      .catch((error: Error) => setProblem(error.message));
  }, [docId, join]);

  if (problem) {
    return (
      <main className="home">
        <p className="notice bad" role="alert">
          {problem}
        </p>
        <p>
          <button className="button" onClick={() => location.reload()}>
            Load the notebook again
          </button>{' '}
          <a href="/">All notebooks</a>
        </p>
      </main>
    );
  }
  if (session) return <OpenNotebook docId={docId} session={session} />;
  if (found && !found.name)
    return <GuestName title={found.title} onName={(name) => void join(found, name)} />;
  return <main className="home quiet">Opening the notebook…</main>;
}

function GuestName({ title, onName }: { title: string; onName: (name: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (!name) return;
    localStorage.setItem('guest-name', name);
    onName(name);
  };
  return (
    <main className="home">
      <h1>{title}</h1>
      <form onSubmit={submit}>
        <label htmlFor="guest">Your name, shown next to your cursor</label>
        <div className="row">
          <input id="guest" name="name" required maxLength={60} autoFocus autoComplete="nickname" />
          <button className="button primary">Open notebook</button>
        </div>
      </form>
    </main>
  );
}

const RUN_ERRORS: Partial<Record<ErrorCode, string>> = {
  run_rejected:
    "That query wasn't started. It's empty, or four queries are already running in this notebook.",
  forbidden: "Your access doesn't allow that.",
};

function OpenNotebook({ docId, session }: { docId: string; session: Session }) {
  const { doc, client, role } = session;
  const editable = role !== 'VIEWER';
  const cells = cellsOf(doc);
  const [, redraw] = useState(0);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const onChange = () => redraw((n) => n + 1);
    cells.observe(onChange);
    const stopSynced = client.on('synced', onChange);
    const stopErrors = client.on('error', (code) => RUN_ERRORS[code] && setMessage(RUN_ERRORS[code]));
    return () => {
      cells.unobserve(onChange);
      stopSynced();
      stopErrors();
    };
  }, [cells, client]);

  const insert = (index: number, type: CellType) => {
    doc.transact(() => cells.insert(index, [createCell(type)]));
  };

  return (
    <div className="notebook">
      <TopBar docId={docId} session={session} onMessage={setMessage} />
      <div className="columns">
        <main>
          {message && (
            <p className="notice" role="status">
              {message}{' '}
              <button className="link" onClick={() => setMessage('')}>
                Dismiss
              </button>
            </p>
          )}
          {!editable && <p className="notice">You can read this notebook but not change it.</p>}
          {cells.toArray().map((cell, index) => (
            <CellView
              key={cellId(cell)}
              cell={cell}
              docId={docId}
              session={session}
              editable={editable}
              onDelete={() => cells.delete(index)}
            />
          ))}
          {editable && (
            <div className="add-cell">
              <button className="button" onClick={() => insert(cells.length, 'sql')}>
                Add SQL cell
              </button>
              <button className="button" onClick={() => insert(cells.length, 'markdown')}>
                Add text cell
              </button>
            </div>
          )}
        </main>
        <Tables docId={docId} session={session} editable={editable} />
      </div>
    </div>
  );
}

const SAVE_TEXT = {
  saved: 'Saved',
  saving: 'Saving',
  'not-saved': 'Not saved. Your edits are kept on this device',
};

function TopBar({
  docId,
  session,
  onMessage,
}: {
  docId: string;
  session: Session;
  onMessage: (text: string) => void;
}) {
  const { client, presence, role } = session;
  const [title, setTitle] = useState(session.title);
  const visitors = useSyncExternalStore(presence.subscribe, presence.visitors);
  const subscribe = useCallback((changed: () => void) => client.on('state', changed), [client]);
  const save = useSyncExternalStore(subscribe, () => client.saveState);
  const online = useSyncExternalStore(subscribe, () => client.online);

  const rename = async (value: string) => {
    const next = value.trim();
    if (!next || next === title) return;
    try {
      await api('PATCH', `/api/docs/${docId}`, { title: next }, session.share);
      setTitle(next);
    } catch (error) {
      onMessage((error as Error).message);
    }
  };
  const share = async (as: 'EDITOR' | 'VIEWER') => {
    try {
      const { path, days } = await api<{ path: string; days: number }>('POST', `/api/docs/${docId}/share`, {
        role: as,
      });
      const link = location.origin + path;
      await navigator.clipboard.writeText(link).catch(() => {});
      onMessage(`Link to ${as === 'EDITOR' ? 'edit' : 'read'}, copied and good for ${days} days: ${link}`);
    } catch (error) {
      onMessage((error as Error).message);
    }
  };
  const stopSharing = async () => {
    try {
      await api('DELETE', `/api/docs/${docId}/share`);
      onMessage('Every share link for this notebook has stopped working.');
    } catch (error) {
      onMessage((error as Error).message);
    }
  };

  return (
    <header className="top">
      <a href="/" className="brand" aria-label="All notebooks">
        Query Pad
      </a>
      <input
        className="title"
        aria-label="Notebook title"
        defaultValue={title}
        readOnly={role === 'VIEWER'}
        maxLength={120}
        onBlur={(event) => void rename(event.target.value)}
        onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
      />
      <span className={`save ${online ? save : 'not-saved'}`} data-testid="save-state" role="status">
        {!online && save === 'saved' ? 'Offline. Reconnecting' : SAVE_TEXT[save]}
      </span>
      <ul className="visitors" aria-label="Also here">
        {visitors.map((visitor) => (
          <li key={visitor.id} style={{ background: visitor.color }} title={visitor.name}>
            {visitor.name}
          </li>
        ))}
      </ul>
      {role === 'OWNER' && (
        <details className="share">
          <summary className="button">Share</summary>
          <div className="menu">
            <button onClick={() => void share('EDITOR')}>Copy a link to edit</button>
            <button onClick={() => void share('VIEWER')}>Copy a link to read</button>
            <button className="danger" onClick={() => void stopSharing()}>
              Turn off all links
            </button>
          </div>
        </details>
      )}
    </header>
  );
}

const BUNDLED = [
  {
    table: 'flights',
    about:
      'US flights, July 2025: date, carrier, flight_number, origin, dest, scheduled_departure, departure_delay, arrival_delay, cancelled, distance',
  },
  {
    table: 'weather',
    about: 'Weather at 30 airports, July 2025: airport, date, high_c, low_c, rain_mm, wind_ms',
  },
];

function Tables({ docId, session, editable }: { docId: string; session: Session; editable: boolean }) {
  const [files, setFiles] = useState<DataFile[]>([]);
  const [status, setStatus] = useState('');
  const load = useCallback(async () => {
    setFiles(await api<DataFile[]>('GET', `/api/docs/${docId}/files`, undefined, session.share));
  }, [docId, session.share]);
  useEffect(() => void load().catch(() => {}), [load]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setStatus(`Uploading ${file.name}`);
    try {
      const path = `/api/docs/${docId}/files?name=${encodeURIComponent(file.name)}`;
      const { table } = await api<DataFile>('POST', path, file, session.share);
      setStatus(`Ready to query as ${table}`);
      await load();
    } catch (error) {
      setStatus((error as Error).message);
    }
  };

  return (
    <aside aria-label="Tables">
      <h2>Tables</h2>
      <dl>
        {BUNDLED.map(({ table, about }) => (
          <div key={table}>
            <dt>{table}</dt>
            <dd>{about}</dd>
          </div>
        ))}
        {files.map((file) => (
          <div key={file.id}>
            <dt>{file.table}</dt>
            <dd>
              Uploaded {file.format}, {(file.bytes / 1e6).toFixed(1)} MB
            </dd>
          </div>
        ))}
      </dl>
      {editable && (
        <label className="upload">
          <span className="button">Upload CSV or Parquet</span>
          <input
            type="file"
            accept=".csv,.parquet"
            onChange={(event) => {
              void upload(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </label>
      )}
      <p className="quiet" role="status">
        {status || (editable ? 'Up to 50 MB. Deleted with the notebook.' : '')}
      </p>
    </aside>
  );
}
