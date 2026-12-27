# Shared Query Pad: architecture

> How `SPEC.md` gets built. If the two disagree, `SPEC.md` wins.

Versions were checked on December 27, 2026. Pin exact versions in the lockfile during setup, and use the newest patch release of the version shown.

## 1. System at a glance

```mermaid
flowchart LR
  B1[browser A] & B2[browser B] <-->|WebSocket| S1[sync server 1]
  B3[browser C] <-->|WebSocket| S2[sync server 2]
  S1 <-->|pub/sub| RD[(Redis)] <--> S2
  S1 & S2 -->|save first| PG[(PostgreSQL)]
  S1 --> Q[job queue] --> RUN[runner: one process per query, DuckDB] --> RES[(result store)]
```

## 2. Tech stack

| Tool | Version | Job, and why this one |
|---|---|---|
| Node.js, TypeScript | 26 LTS, pnpm workspace | Servers |
| React, CodeMirror 6 | 19.3, 6 | Editor |
| Yjs | 13.6 | Shared document that merges without conflicts |
| ws | 8.23 | WebSocket server |
| DuckDB | 2.0 Node client | Query engine |
| PostgreSQL, Redis | 18, 8 | Durable storage; messages between servers |
| Zod | 4.6 | Checks every message |
| Playwright, Vitest | 1.66, 5.1 | Browser and unit tests |

## 3. Folder tree

```text
query-pad/
  packages/
    shared/   # document shape, message schemas, hashes
    web/      # React app: editor, presence, results, offline store
    sync/     # sockets, auth, persistence, snapshots, pub/sub
    runner/   # queue worker, child process, sandbox, limits
  db/migrations/
  data/{flights,weather}.parquet      # small bundled sets
  e2e/  tests/{converge,crash,attack,load}/
  compose.yaml
```

Every repo also has `README.md`, `SPEC.md`, `ARCHITECTURE.md`, `Makefile`, `.env.example`, `.github/workflows/ci.yml`, and `docs/` with `PLAN.md`, `DECISIONS.md`, `INCIDENTS.md` and `RESULTS.md`.

## 4. Data and external services

| Source or service | Access | Limits and traps |
|---|---|---|
| Bundled datasets | Two small public-domain Parquet files | Keep each under 10 MB |
| User uploads | CSV or Parquet, 50 MB | Read by the runner only, never by the sync server |

## 5. Schemas and interfaces

```text
Y.Doc
  cells: Y.Array<Y.Map { id, type: "sql" | "markdown", source: Y.Text }>
  runs:  Y.Map<cellId, { runId, status, startedBy, sourceHash }>     # no result rows here
```
```sql
doc(id, title, owner_id, created_at)
doc_member(doc_id, user_id, role)                 -- OWNER, EDITOR, VIEWER
share_link(token_hash PK, doc_id, role, expires_at)
doc_update(doc_id, seq bigint, client_id, client_seq, update bytea, created_at,
           PRIMARY KEY (doc_id, seq), UNIQUE (doc_id, client_id, client_seq))
doc_snapshot(doc_id, seq, state bytea, PRIMARY KEY (doc_id, seq))
run(id, doc_id, cell_id, sql, source_hash, status, error, rows, ms, result_path, expires_at)
```
Socket messages: `hello {token, docId, stateVector}`, `sync {updates, seq}`, `edit {clientSeq, update}`, `ack {clientSeq, seq}`, `presence {cursor, name, color}`, `error {code}`.

## 6. Core logic

**Edit path.** Check role, append to `doc_update`, commit, send `ack`, then broadcast. The unique key makes a resend harmless.

**Load.** Newest snapshot plus later updates. Take a snapshot every 500 updates, and keep the old rows until the snapshot has been read back and compared.

**Client.** Edits stay in IndexedDB until confirmed. On reconnect, send the state vector, get what's missing, resend what isn't confirmed.

**Two servers.** After saving, publish the document ID and sequence to Redis. The other server reads new rows from Postgres. A missed message is caught by the next one, since sequences show gaps.

**Runner.** One child process per query:
1. Open an in-memory database, load the allowed files into tables.
2. Turn off outside access and extension loading, set a 512 MB limit and 2 threads, then lock the configuration.
3. Run the query. The parent kills the process after 10 seconds.
4. Return at most 10,000 rows. The process has no network, no secrets in its environment, and a read-only folder.

**Stale marks.** Hash the trimmed text at run time and compare with the current text.

**Permissions** are checked on `hello` and again on every `edit` and `run`, since a role can change mid-session.

## 7. Environment variables

"Human" means a person must create the value. Everything else has a working default in `.env.example`.

| Variable | Purpose | Who | Where it goes |
|---|---|---|---|
| `DATABASE_URL` | Postgres | Default from Compose | `.env` |
| `REDIS_URL` | Redis | Default from Compose | `.env` |
| `SESSION_SECRET` | Signs sessions | Generated | `.env` |
| `GITHUB_CLIENT_ID` | Sign-in | Human, M4 | `.env` |
| `GITHUB_CLIENT_SECRET` | Sign-in | Human, M4 | `.env` |
| `ALLOW_DEV_LOGIN` | Test sign-in; the server refuses to start if set in production | Default `true` locally | `.env` |

## 8. Commands

| Command | What it does |
|---|---|
| `make setup` | Packages, browsers, containers, hooks |
| `make verify` | Lint, types, unit tests, 5 convergence seeds, attack list, two-browser test |
| `make demo` | Start everything and open two windows |
| `make converge SEEDS=100` | Full convergence test |
| `make crash-test` | Kill the server 50 times while editing |
| `make attack` | Sandbox attacks |
| `make load USERS=50` | Latency test |
| `make release-check` | Fresh clone, full verify, README numbers against result files, AI assistance note, secrets scan |
| `make clean-data` | List downloaded and rebuilt data with sizes, then delete it. Results and fixtures stay |

## 9. Testing

- **Convergence:** real clients, simulated network with delay, loss and long disconnects. The seed is printed.
- **Crash:** `SIGKILL` between save and `ack`, and between `ack` and broadcast.
- **Attack list** in one file, and it only grows.
- **Snapshots:** state from a snapshot equals state from all updates.

## 10. Failure handling

| What goes wrong | What the system does |
|---|---|
| Postgres is down | Edits are kept locally, and the app shows "Not saved" |
| Redis is down | Each server still works; the other server's users catch up by polling every 5 seconds |
| Query runs out of memory | Only that process dies, with a clear error |
| Two people merge into invalid SQL | Allowed. The query fails with a normal error |

## 11. Decisions already made

| Decision | Why | Reconsider when |
|---|---|---|
| Save before broadcast | Nobody sees an edit that could vanish | Latency passes 100 ms |
| One process per query | The operating system can always end it | Startup time dominates |
| Results outside the document | Shared documents never shrink |  |

## 12. Cost and limits

$0 locally. If hosted, the runner needs a container host with real isolation. Keep it to invited people.

Downloaded and rebuilt data stays in `data/`, out of git. `make clean-data` frees that space once the results are saved.

## 13. Extension points

New work goes through these, so what already works keeps working.

| To add | Do this | Keep stable |
|---|---|---|
| Cell type | New `type` value and a renderer | Results stay out of the shared document |
| Query engine | Another runner with the same job format | The attack list must pass |
| Sign-in | Anything that returns a user ID and role | Role checks on every edit |
