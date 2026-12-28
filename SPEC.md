# Shared Query Pad: spec

> Google Docs for SQL: several people edit one notebook, run queries, and lose nothing when a connection drops.

**Project 23 of 30** · Web apps · Repo: `query-pad` · Spec version 3, December 27, 2026

This file is the single source of truth for what to build and what "done" means. How it's built is in `ARCHITECTURE.md`.

## 1. Overview

Teams share SQL by pasting it into chat. This app is a live notebook where several people type at once, see each other's cursors, run queries on shared data, and keep working through a dropped connection.

**The question:** can an editor promise that no confirmed edit is ever lost, whoever disconnects or whichever server dies?

**Output:** a working notebook with a test that edits like five impatient people and always ends with identical documents.

**Audience:** full-stack and product engineering recruiters.

## 2. Goals

- **G1.** Let several people edit at once without locks or overwrites.
- **G2.** Keep every confirmed edit through disconnects and server crashes.
- **G3.** Run untrusted SQL safely.
- **G4.** Make clear when a result no longer matches its query.
- **G5.** Work across two servers.

## 3. Non-goals

- Charts and dashboards.
- Connecting to outside databases.
- Comments, history browsing or permissions per cell.
- Python cells.

## 4. Deliverables

1. React editor with live cursors and results.
2. Sync server with durable storage.
3. Sandboxed query runner.
4. Convergence, crash and attack test suites.
5. Latency report at 2, 10 and 50 users.

## 5. Acceptance criteria

The project is done when every row is true, with evidence in `docs/RESULTS.md`. Thresholds are targets to test against, not results. If one is missed, publish the measured value and the reason.

| ID | Must be true | How it is checked | Type |
|---|---|---|---|
| AC1 | 5 simulated users, 10,000 edits and random disconnects end with identical documents | `make converge`, 100 seeds | Build |
| AC2 | Killing the server mid-edit loses no confirmed edit | `make crash-test`, 50 kills | Build |
| AC3 | Every attack in the list is blocked: file reads, writes, extensions, settings, huge joins, endless queries | `make attack` | Build |
| AC4 | A result is marked stale as soon as its query text changes, and clears if the text is restored | Browser test | Build |
| AC5 | Edit latency (p50 and p95) is reported at 2, 10 and 50 users | `make load` | Build |
| AC6 | Someone without access can't read or change a document through the WebSocket | Test with missing, expired and wrong tokens | Build |
| AC7 | The two-browser test passes in CI | Playwright, with two servers | Build |

## 6. Build plan

**Build this as fast as quality allows.** There's no deadline and no padding. It's ready when the rows in section 5 are met, whether that takes 30 minutes or two days, and nothing in section 5 gets cut to save time.

| Part | Estimate |
|---|---|
| Building, including tests and fixes | 1.25 to 1.5 hours |
| Runs unattended | 1 hour: 100 merge tests, crash tests, load test |
| Owner's time | 30 minutes: GitHub sign-in app, trying it with a friend |
| Ready to publish | About 2.5 hours |

These are estimates made before building. They leave out pauses for usage limits. Building and unattended runs overlap. Actual times go in `docs/PLAN.md`.

**Fastest order:** settle the message format, then build the editor, sync server and query runner side by side. The merge tests run in the background from the first save.

| ID | Milestone | Work | Done when |
|---|---|---|---|
| M0 | Two browsers | One shared text box over WebSockets, nothing saved | Both windows agree after typing at once |
| M1 | Durable | Save before broadcast, confirmations, snapshots, reload | AC1 and AC2 pass |
| M2 | Notebook | Cells, cursors, offline storage | Offline edits merge on reconnect |
| M3 | Queries | Runner, sandbox, results, stale marks | AC3 and AC4 pass |
| M4 | Accounts | Sign-in, share links, checks on the socket | AC6 passes |
| M5 | Scale | Two servers, load test | AC5 and AC7 pass |
| M6 | **Publish** | README, final check from a fresh clone, tag `v1.0.0` | Every Build row has evidence, `make release-check` passes, and the owner makes the repo public |

**M0 is a gate.** Go if edits typed at the same moment in the same word merge the same way in both windows, 100 times out of 100. If not, the setup is wrong; fix it before saving anything.

## 7. Rules for data and claims

- "Confirmed" has one meaning: the server saved it to disk and said so. The app shows "Saving" until then.
- Uploaded files belong to the document and are deleted with it. Limit 50 MB.
- Don't run the query runner on a public address without the attack suite passing on that exact build.

## 8. Changes from the original plan

| Plan said | Now | Why |
|---|---|---|
| Nothing confirmed is lost | Added a confirmation message | Yjs has no built-in "saved" signal, so there was nothing to test |
| Read-only database with file access off | Load data first, then lock settings, inside a separate process with an operating-system limit | A lock inside the database isn't enough alone |
| Results outside the shared document | Same, and removed 24 hours after the last view | They'd fill the disk |

## 9. Decisions open to the owner

None are open. Settled:

- **Sign-in.** Owners sign in with GitHub, and guests use share links. GitHub sign-in needs an OAuth app. Without one, a test sign-in works in development only.

## 10. Later versions

The project is complete without these. Each can be added at any time, in any order. `ARCHITECTURE.md` section 13 shows where each kind of change goes.

| Feature | What it adds | Where it plugs in |
|---|---|---|
| Charts | Turn a result into a chart | New cell type |
| History | See and restore earlier versions | Updates are already stored in order |
| Comments | Discuss a line | New shared map in the document |
