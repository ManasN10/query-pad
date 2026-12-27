# Incidents

Real failures found while building, and the test that now catches each one.

## 1. The crash test passed on a server that lied

**What happened.** The server was broken on purpose to confirm edits before saving them. The crash test still passed, with 6 kills and nothing reported lost.

**Why.** Every timed kill landed after the save, so the only unsafe moment was never hit.

**Now.** Kills also land just before a save. The same broken server then lost a confirmed edit on the first kill. That one gap also hid every later edit by the same person, because their text depended on it.

**Test:** `make crash-test`, kill point `before-save`.

## 2. An attack was "blocked" by a typo

**What happened.** The attack that sorts a join of three tables ended at once, but not because of a limit. Its arithmetic overflowed, so the sandbox was never tested.

**Why.** Any error could have passed for a block.

**Now.** Each attack names the message it must end with. That check is what exposed this one, and the query now runs until the 10-second limit stops it.

**Test:** `make attack`.

## 3. A missing guard that no large test noticed

**What happened.** The rule that drops edits queued behind a failed save was removed on purpose. The merge test still passed.

**Why.** Its simulated people always come back and send everything again, which repairs the gap. Someone who closes their laptop for good would not.

**Now.** A small test fails one save, then makes sure nothing behind it was stored.

**Test:** `tests/unit/outages.test.ts`, "edits queued behind a failed save are not saved without it".

## 4. Setup failed on the owner's Mac

**What happened.** The first try on a Mac stopped with "pnpm: No such file or directory". Installing pnpm by hand didn't help.

**Why.** The Makefile called a `pnpm` command, and npm had installed it in a folder that wasn't on the PATH. The cloud machine and CI already had the command, so the release check never noticed. The Mac also had Node 24, not 26.

**Now.** The Makefile runs pnpm through `npx` when the command is missing. Node 24 works too, and setup checks Node and Docker first.

**Test:** `make setup` and `make verify` with Node 24 and no pnpm on the path, run by hand.

## 5. Losing the database at the wrong moment ended the server

**What happened.** While checking Node 24, a test run reported an error nobody handled: "Connection terminated".

**Why.** If the connection dropped after connecting but before listening for finished queries, the error had no handler. Node ends a process for that.

**Now.** The server waits a second and connects again.

**Test:** `tests/unit/startup.test.ts`, which failed before the fix.
