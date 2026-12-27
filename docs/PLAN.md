# Plan and progress

Times are UTC. Estimates come from `SPEC.md` section 6. To resume, continue at the first unchecked box.

| Milestone | Estimate (all building)    | Started          | Finished |
| --------- | -------------------------- | ---------------- | -------- |
| Setup     | 1.25 to 1.5 hours in total | 2026-12-27 17:04 |          |

## Setup

- [x] Repo, identity, hooks (a commit with banned text was blocked)
- [x] Workspace, lockfile, Compose, database schema

## M0 Two browsers

- [ ] Two windows typing in the same word at the same moment agree 100 times out of 100 (`e2e/same-word.spec.ts`)

## M1 Durable

- [x] Save, confirm, then broadcast
- [x] Snapshots that are read back and compared
- [x] Convergence test and crash test, small runs
- [ ] Full runs: 100 seeds, 50 kills

## M2 Notebook

- [ ] Editor, cells, live cursors
- [ ] IndexedDB outbox, offline edits merge on reconnect

## M3 Queries

- [ ] Bundled datasets
- [ ] Attack list, then the sandbox
- [ ] Queue worker, results, 24-hour cleanup
- [ ] Uploads
- [ ] Stale marks

## M4 Accounts

- [ ] Development sign-in, GitHub sign-in against a fixture
- [ ] Share links, role checks on the socket, removal while connected

## M5 Scale

- [ ] Two-browser test on two servers in CI
- [ ] Latency at 2, 10 and 50 users

## M6 Publish

- [ ] README, `make release-check`, tag `v1.0.0` after the owner confirms the README note
