# Shared Query Pad

Google Docs for SQL: several people edit one notebook, run queries, and lose nothing when a connection drops.

**Can an editor promise that no confirmed edit is ever lost, whoever disconnects or whichever server dies?** In every test here, yes. The server saves an edit before it confirms it or shows it to anyone, and an edit without a confirmation is sent again.

| Test | Result |
|---|---|
| Five people, bad connections, two servers | 100 of 100 runs ended with identical documents, over 1,000,000 edits and 1,909 cut connections |
| Killing the server while people type | 0 of 22,587 confirmed edits lost, over 50 server kills |
| Attacks on the query sandbox | 39 of 39 attacks blocked |

```mermaid
flowchart LR
  A[Browser] -- edit --> S1[Sync server 1]
  S1 -- 1. save --> PG[(PostgreSQL)]
  S1 -- 2. confirm --> A
  S1 -- 3. show others --> B[Browser]
  S1 <-- new edits --> R[(Redis)] <--> S2[Sync server 2] <--> C[Browser]
  PG -- queued query --> W[Runner] --> D[One container per query, DuckDB]
```

## Run it

You need Node 26 and Docker.

```sh
make setup
make demo
```

`make demo` starts two servers and opens one notebook on both. Give each window a different name and type in both. `make verify` runs the checks, and `make help` lists the rest.

## What it does

- **Edits merge.** Two people can type in the same word at once. Cursors carry names.
- **Offline work is kept.** Unconfirmed edits wait in the browser, even if the tab closes, and merge when the connection returns.
- **Queries are contained.** Each one runs in its own container with no network, no secrets and a read-only file system. It is stopped after 10 seconds.
- **Old results say so.** When a query's text changes, its result is marked outdated. Restore the text and the mark goes away.
- **Access is checked on every edit.** Turning off a share link stops the people already using it.

## How fast edits arrive

Everyone types five characters a second in one notebook.

| People | Confirmed, median | Confirmed, 95th percentile | Seen by others, median | Seen by others, 95th percentile |
|---|---|---|---|---|
| 2 | 3 ms | 3.8 ms | 5.1 ms | 6.3 ms |
| 10 | 2.2 ms | 3.6 ms | 3.6 ms | 5.6 ms |
| 50 | 2.1 ms | 4.7 ms | 3.6 ms | 6.9 ms |

The people, both servers and the databases shared one 4-core cloud machine, so these times leave out the network. Add the round trip between you and your server.

## How sure this is

- The merge test uses the same client code as the browser, a real PostgreSQL and two servers. A seed sets the edits and the disconnects, but not the exact timing between processes.
- The crash test ends the server process. It doesn't cut power to the database's disk, so that part of the promise rests on PostgreSQL.
- The sandbox was tested against a list of known attacks. That is not proof against unknown ones. Host the runner only for people you invite.
- GitHub sign-in was tested against a stand-in for GitHub, not yet against GitHub itself.

## What went wrong

- **The crash test passed on a server that lied.** Broken on purpose, the server confirmed edits before saving them, and the test missed it. Kills now also land just before a save.
- **An attack was blocked by a typo.** Its arithmetic failed before the sandbox had to do anything. Each attack now names the message it must end with.
- **The merge test missed a removed safety check.** Its simulated people always came back and repaired the damage. A separate test now covers someone who never returns.

Details are in [docs/INCIDENTS.md](docs/INCIDENTS.md).

## What could come next

Charts from a result, a history of earlier versions, and comments on a line. [SPEC.md](SPEC.md) lists where each one would plug in.

## Sources

- `flights`: US Bureau of Transportation Statistics, on-time performance, July 2025. Public domain.
- `weather`: NOAA GHCN-Daily, 30 airport stations, July 2025. Public domain.

`scripts/build-datasets.ts` rebuilds both. The design is in [ARCHITECTURE.md](ARCHITECTURE.md), and every measured number is in [docs/RESULTS.md](docs/RESULTS.md).

## AI assistance

AI coding tools did most of the typing here: the editor, sync server, query sandbox and tests were generated with Claude (Anthropic) via Claude Code, working from the spec in this repo.
