import { useEffect, useState, type FormEvent } from 'react';
import { api, type DocSummary, type Me } from './api.ts';

export function Home() {
  const [me, setMe] = useState<Me | null>(null);
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [error, setError] = useState('');

  const load = async () => {
    try {
      const who = await api<Me>('GET', '/api/me');
      setMe(who);
      if (who.user) setDocs(await api<DocSummary[]>('GET', '/api/docs'));
    } catch (problem) {
      setError((problem as Error).message);
    }
  };
  useEffect(() => void load(), []);

  const submit = (work: (value: string) => Promise<unknown>) => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    try {
      await work(String(new FormData(event.currentTarget).get('value')));
    } catch (problem) {
      setError((problem as Error).message);
    }
  };

  const create = submit(async (title) => {
    const { id } = await api<{ id: string }>('POST', '/api/docs', { title });
    location.href = `/d/${id}`;
  });
  const devLogin = submit(async (name) => {
    await api('POST', '/api/dev-login', { name });
    await load();
  });
  const remove = async (doc: DocSummary) => {
    if (!window.confirm(`Delete "${doc.title}" with its files and results? This can't be undone.`)) return;
    await api('DELETE', `/api/docs/${doc.id}`).catch((problem: Error) => setError(problem.message));
    await load();
  };
  const signOut = async () => {
    await api('POST', '/api/logout');
    location.reload();
  };

  return (
    <main className="home">
      <header className="home-head">
        <h1>Query Pad</h1>
        {me?.user && (
          <span className="who">
            {me.user.name}{' '}
            <button className="link" onClick={() => void signOut()}>
              Sign out
            </button>
          </span>
        )}
      </header>
      {error && (
        <p className="notice bad" role="alert">
          {error}
        </p>
      )}
      {me && !me.user && (
        <section className="sign-in">
          <p>Write SQL together in one notebook. Sign in to create one.</p>
          {me.github && (
            <a className="button primary" href="/auth/github">
              Sign in with GitHub
            </a>
          )}
          {me.devLogin && (
            <form onSubmit={devLogin}>
              <label htmlFor="name">Your name (test sign-in, for local use only)</label>
              <div className="row">
                <input id="name" name="value" required maxLength={60} autoComplete="nickname" />
                <button className="button primary">Sign in</button>
              </div>
            </form>
          )}
          {!me.github && !me.devLogin && <p>Sign-in is not set up on this server.</p>}
        </section>
      )}
      {me?.user && docs && (
        <>
          <form onSubmit={create}>
            <label htmlFor="title">New notebook</label>
            <div className="row">
              <input id="title" name="value" required maxLength={120} placeholder="Late flights in July" />
              <button className="button primary">Create</button>
            </div>
          </form>
          {docs.length === 0 ? (
            <p className="quiet">No notebooks yet. Name one above to start.</p>
          ) : (
            <ul className="doc-list">
              {docs.map((doc) => (
                <li key={doc.id}>
                  <a href={`/d/${doc.id}`}>{doc.title}</a>
                  <time dateTime={doc.createdAt}>{new Date(doc.createdAt).toLocaleDateString()}</time>
                  {doc.role === 'OWNER' && (
                    <button className="link danger" onClick={() => void remove(doc)}>
                      Delete
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
