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

## 4. Setup skipped a tool the owner's Mac didn't have

**What happened.** The first try on a Mac stopped with "pnpm: No such file or directory".

**Why.** Setup looked for pnpm through Corepack, not for the `pnpm` command the later steps call. The cloud machine and CI already had that command, so the release check never noticed.

**Now.** Setup looks for the command itself, and checks the Node version and Docker first. Running `make demo` before setup says so.

**Test:** `make setup` on a path without pnpm, run by hand.
