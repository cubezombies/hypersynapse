# Self-repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A damaged vault is noticed, repaired from what it still holds plus its newest good backup, and reported to the user; a torture test shows how well that works.

**Architecture:** A new `packages/service/src/repair/` holds four small parts: swapping files safely, reading a damaged file, building the repaired one, and deciding when to repair. Checks run in a worker thread like today's checkpointer. The repair itself runs on the service thread under the vault's lock, so other calls wait; the service tells the client first, so they don't time out.

**Tech Stack:** TypeScript, Node ≥ 25.5 (single executable), better-sqlite3-multiple-ciphers 13.2.0, zod 4, vitest; Python ≥ 3.10 client.

**Spec:** docs/superpowers/specs/2026-12-23-self-repair-design.md

## Global Constraints

- Vault format 5, protocol 1.6.0 (additive), release 0.9.0. No new dependencies.
- The original damaged file is never written to, and never deleted by a repair.
- Only `store/sqlite.ts` and the worker sources load the engine. The key never reaches a log, error, event, result or file.
- Recall stays ≤ 100 ms at 50,000 memories during a check. Golden recall results unchanged.
- Damaged files: 90 days, at most 3 per vault. Two repairs within 7 days, then no more.
- Damage means engine codes starting `SQLITE_CORRUPT`, or `SQLITE_NOTADB`. `SQLITE_BUSY`, `SQLITE_FULL` and `SQLITE_IOERR*` never start a repair.
- `health.*` is user scope only. `hello` carries counts, never ids or text.
- Wording never says "never loses a memory".
- Every damage test runs plain and with a key. The repo is public: no personal paths or names.
- Commits end with the session's attribution line. No push or merge without the owner's word.

## Review Focus

1. A virus scanner holds the vault file while it is moved: retry for 5 s, then leave everything as it was and report. (Task 1)
2. Memories written in the last minute exist only in the write log: a repair keeps them. (Task 5)
3. The first start of 0.9.0 meets a damaged vault of format 4: it is repaired, not lost in the upgrade. (Task 7)
4. Two vaults in one folder: backups, damaged files and the repair limit of one never affect the other. (Task 7)
5. The app closes during a repair: the client kills the service after 2 s, and the next start ends with a whole vault. (Task 8)

## File Structure

| File | Does |
|---|---|
| `service/src/repair/swap.ts` | put a new file in the vault's place, safe against a crash at any step |
| `service/src/repair/head.ts` | keep and use the copy of the first page |
| `service/src/repair/salvage.ts` | read everything readable from a copy of a damaged file |
| `service/src/repair/rebuild.ts` | build the repaired vault from salvage and backup |
| `service/src/repair/repair.ts` | decide, run, limit and report a repair |
| `service/src/health/check.ts`, `health-worker.cjs` | full check of a file in a worker |
| `service/src/health/health.ts` | last result, healing one memory, `health.*` handlers |
| `service/src/memory/hash.ts` | a memory's fingerprint |
| `service/src/store/worker.ts` | `spawnWorker`, moved out of `checkpointer.ts` |
| `service/test/damage.ts` | test helper: seeded vaults and each kind of damage |

---

### Task 1: Safe swap, and restoring over a damaged vault

**Files:**
- Create: `packages/service/src/repair/swap.ts`, `packages/service/test/damage.ts`, `packages/service/test/swap.test.ts`
- Modify: `packages/service/src/backup/backups.ts` (`restoreBackup`), `packages/service/src/store/db.ts` (`openVault` calls `finishSwap` right after taking the lock)
- Test: `packages/service/test/backups.test.ts`

**Interfaces:**
- Produces:
  - `swapIn(vaultPath: string, freshPath: string, now: Date, onStep?: (step: 'noted' | 'moved' | 'placed') => void): { damagedFile: string }`
  - `finishSwap(vaultPath: string): boolean` (true if it completed one)
  - `damagedFiles(vaultPath: string): Array<{ file: string; at: Date; bytes: number }>`, newest first; files are `damaged/<vault name>-<stamp>.db` with `-wal` beside it
  - Test helper: `seeded(dir: string, n: number, opts?: { key?: string }): { path: string; ids: string[] }`, `hurt: Record<'head' | 'cut' | 'tablePage' | 'indexPage' | 'pages20' | 'text', (path: string) => void>`. Table and index pages are found with `dbstat`; `text` changes 40 bytes inside one body.

Order inside `swapIn`: flush the fresh file to disk; write the note `<vault>.swap.json` `{ fresh, damagedFile }` and flush it; move the vault file and its `-wal`; delete `-shm`; move the fresh file in; delete the note. `finishSwap`: with a note, if the fresh file still exists, redo from the move (skipping what is already moved), else only delete the note.

- [ ] **Step 1: Failing tests** in `swap.test.ts`

```ts
for (const step of ['noted', 'moved', 'placed'] as const)
  test(`a crash after "${step}" ends with the new file in place and the old one kept`, ...);
  // onStep throws at `step`; then finishSwap(path) === true; vault bytes === fresh bytes; damagedFiles(path).length === 1
test('after a crash the vault is never a new, empty one', ...);   // crash at 'moved', then openVault: count === n
test('a file held open for 1 s is waited for', ...);              // injected rename failing with EBUSY for 1 s
test('a file that stays held leaves the vault as it was', ...);   // EBUSY throughout: throws, vault opens, no note left
```

`backups.test.ts`: for each of `tablePage`, `indexPage`, `pages20`: `backup.restore` succeeds, the count equals the backup's, and `savedCurrentAs` names a file in `damaged/`.

- [ ] **Step 2:** Run `npx vitest run packages/service/test/swap.test.ts packages/service/test/backups.test.ts`. Expected: FAIL; the restore cases with "the backup could not be written".
- [ ] **Step 3: Implement.** `restoreBackup` copies the backup to `<vault>.fresh`, opens it once to migrate it, closes it, then calls `swapIn`. It still makes the before-restore copy when the vault can be copied, and then removes the moved file. When copying fails with damage, the moved file is the saved copy. A vault that opened keeps working if any step before the swap fails.
- [ ] **Step 4:** Run the same command. Expected: PASS, including every earlier restore test.
- [ ] **Step 5:** Commit `fix: a backup can be restored over a damaged vault`.

### Task 2: Every backup is checked

**Files:**
- Create: `packages/service/src/store/worker.ts`, `packages/service/src/health/check.ts`, `packages/service/src/health/health-worker.cjs`, `packages/service/test/check.test.ts`
- Modify: `store/checkpointer.ts`, `backup/backups.ts`, `housekeeping/housekeeping.ts`, `packages/service/scripts/build-sea.mjs` (second asset, `health-worker`), protocol `methods.ts` (`backup.list` items gain `checked: boolean | null`)

**Interfaces:**
- Produces:
  - `spawnWorker(name: 'checkpoint-worker' | 'health-worker', data: object): Worker`
  - `checkFile(path: string, key?: Key): Promise<{ ok: boolean; problems: string[]; badText: string[] }>`; at most 20 problems; `badText` is memory ids, always `[]` until Task 3
  - `takeCheckedBackup(ctx: Ctx, now: Date): Promise<{ file: string; bytes: number }>`, used by housekeeping and `backup.now`
  - `newestGoodBackup(vaultPath: string, appId: string, key?: Key): Promise<string | null>`: file name, checking from newest to oldest
  - `rotateBackups(vaultPath, keepDaily, keepWeekly, now?, keepAlso?: string)`

Results are kept in meta `backup.checked` as `{ [file]: boolean }`, without files that are gone. `null` in the list means never checked.

- [ ] **Step 1: Failing tests**

```ts
test('a healthy file passes, each kind of page damage fails', ...);      // ok true; head, cut, tablePage, indexPage, pages20: ok false
test('a backup that fails its check is removed and reported', ...);      // hurt between copy and check (injected): file gone, warning 'backup: ...'
test('rotation keeps the newest good backup beyond the limits', ...);    // keepDaily 0, keepWeekly 0, keepAlso: that file stays
test('backup.list says which backups were checked', ...);                // true for new ones, null for an older one
test('50,000 memories are checked while recall answers within 100 ms', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/check.test.ts packages/service/test/backups.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The worker opens the file read-only, unlocks it with the key from `workerData`, runs `PRAGMA integrity_check(20)` and posts the result. A worker that cannot start or dies is a failed check run, never "damaged".
- [ ] **Step 4:** Same command: PASS. Then `npm run build:service && npx vitest run packages/service/test/sea.smoke.test.ts`, with a new smoke test that `backup.now` answers and the file is listed as checked: PASS.
- [ ] **Step 5:** Commit `feat: every backup is checked when it is made`.

### Task 3: Fingerprints (vault format 5)

**Files:**
- Create: `packages/service/src/memory/hash.ts`, `packages/service/test/hash.test.ts`
- Modify: `store/migrations.ts`, protocol `constants.ts` (`FORMAT_VERSION = 5`, event type `repaired`), `memory/memories.ts` (create, revise), `vault/transfer.ts` (import), `health/health-worker.cjs`; the selection of memories in `recall/recall.ts`, `recall/spread.ts`, `learning/state.ts`, `reflection/pool.ts`, `reflection/finders.ts`

**Interfaces:**
- Produces:
  - `memoryHash(m: { kind: string; title: string; body: string; tags: string }): string`: SHA-256 hex of the four fields as a JSON array; `tags` is the stored text
  - Columns `memories.content_hash TEXT NOT NULL DEFAULT ''`, `memories.damaged INTEGER NOT NULL DEFAULT 0`
  - Table `repairs(id TEXT PRIMARY KEY, at TEXT NOT NULL, summary_json TEXT NOT NULL, dismissed_at TEXT)`
  - `Memory` gains optional `damaged: true`

- [ ] **Step 1: Failing tests**

```ts
test('a format 4 vault gets a fingerprint for every memory', ...);          // no row with '' and each equals memoryHash(row)
test('writing, revising and importing keep the fingerprint right', ...);
test('changing status, trust, priority or use counts leaves it alone', ...);
test('checkFile names the memory whose text changed', ...);                 // plain vault, hurt.text: ok false, badText === [id]
test('the worker and the service compute the same fingerprint', ...);       // titles with quotes, emoji, U+2028, a lone surrogate
test('a damaged memory is not recalled, promoted or given to reflection', ...); // flag set directly, for kinds rule, lesson, knowledge
test('the user editing a damaged memory clears the mark', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/hash.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Hash the UTF-8 bytes as read back from the database, so a lone surrogate gives one answer. A damaged rule stays in `rules.list` for the user, marked, and never reaches recall.
- [ ] **Step 4:** Run `npx vitest run packages/service packages/protocol`: PASS, golden recall unchanged. Then `npm run schema && npm run docs`.
- [ ] **Step 5:** Commit `feat: a fingerprint for every memory, vault format 5`.

### Task 4: The daily check, and healing one memory

**Files:**
- Create: `packages/service/src/health/health.ts`, `packages/service/src/repair/head.ts`, `packages/service/test/health.test.ts`
- Modify: `housekeeping/housekeeping.ts` (check before backup), `handlers.ts`, `store/db.ts` (`close` renews the head), `vault/encrypt.ts` (removes the old head), protocol `methods.ts`, client `apis.ts`, `client-py/hypersynapse_client/vault.py`, `ui/src/bridge.ts`

**Interfaces:**
- Consumes: `checkFile`, `newestGoodBackup`, `memoryHash`
- Produces:
  - `keepHead(vaultPath: string): void` (temporary file, then rename), `readHead(vaultPath: string): Buffer | null`
  - `runCheck(ctx: Ctx, now: Date): Promise<HealthCheck>`
  - Protocol types:

```ts
HealthCheck = { at: Iso, ok: boolean, problems: string[] }
RepairSummary = { id: Id, at: Iso, kept: int, lost: int, lostAtLeast: boolean, fromBackup: Id[], maybeDeleted: Id[],
                  backup: string | null, damagedFile: string, dismissed: boolean }   // id lists capped at 500
'health.status'  → { lastCheck: HealthCheck | null, damaged: Id[], repairs: RepairSummary[], blocked: 'repeated_damage' | null }
'health.check'   → HealthCheck
'health.dismiss' { id } → { ok: true }
```

  - Client names: `healthStatus`, `checkHealth`, `dismissRepair`; Python `health_status`, `check_health`, `dismiss_repair`

- [ ] **Step 1: Failing tests**

```ts
test('housekeeping checks first; a healthy vault says so', ...);                  // status.lastCheck.ok === true
test('changed text is put back from the newest backup that has it right', ...);   // body equals the original, damaged []
test('changed text without a good copy is marked, not removed', ...);             // damaged === [id], memory.get still answers
test('a memory changed since the backup is marked, not put back to old text', ...); // the backup's hash differs from the stored one
test('a page problem is returned as damage, for the repair to pick up', ...);     // runCheck: ok false
test('a clean close leaves a head equal to the first 4096 bytes', ...);
test('encrypting a vault removes its plain head', ...);
test('modelApi has no health methods', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/health.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Healing takes the backup's text only if its hash equals the hash stored in the live row. It writes a revision by actor `policy` with reason `text restored from a backup`. A failing check skips that day's backup.
- [ ] **Step 4:** `npx vitest run packages/service packages/client-ts packages/protocol` and `python -m unittest discover -s packages/client-py -t packages/client-py`: PASS. Regenerate schema and docs.
- [ ] **Step 5:** Commit `feat: the vault is checked every day, and changed text is put back`.

### Task 5: Reading a damaged file

**Files:**
- Create: `packages/service/src/repair/salvage.ts`, `packages/service/test/salvage.test.ts`

**Interfaces:**
- Consumes: `readHead`, `memoryHash`
- Produces: `salvage(vaultPath: string, workDir: string, key?: Key, atLeast?: { rowids?: Record<string, number>; bytes?: number }): Salvage | null` (null: nothing readable)

```ts
interface Salvage { format: number; appId: string; tables: Map<string, SalvagedTable>; close(): void }
interface SalvagedTable { columns: string[]; rows(): Iterable<Record<string, SqlValue>>; complete(): boolean; badRows(): number }
// complete() and badRows() are final once rows() has ended
```

Method, which the tests don't fix:
1. Copy the file and its `-wal` to `workDir`. If the size in the head page is larger than the file, pad the copy with zeros to it.
2. If it doesn't open, put the kept head on the copy and try again. In a plain file also set bytes 92–95 to 0, so the engine takes the page count from the file and not from the old head.
3. Read each table by rowid, `NOT INDEXED`: scan on from the last good row; at an error try single rowids until one answers, then scan again. Stop at the largest of the table's own maximum, `sqlite_sequence` and `atLeast.rowids[table]`, plus 10,000.
4. Rows of `memories` whose fingerprint is wrong count as bad.

- [ ] **Step 1: Failing tests**, each plain and with a key

```ts
// 4,000 memories, half of them written after the last clean close
test('one bad page loses only the rows on it', ...);              // at least 3,980 rows, complete() === false
test('20 bad pages still give at least 3,800', ...);
test('a bad index page loses nothing', ...);                      // 4,000 rows, complete() === true
test('a wiped start is read with the kept head', ...);            // plain: all 4,000; with a key: at least the 2,000 older ones
test('a wiped start with no head gives null', ...);
test('a file cut in half gives at least 1,500', ...);
test('memories only in the write log are found', ...);            // copy made while the service holds an uncheckpointed WAL
test('the original keeps its bytes and gets no new files beside it', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/salvage.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as above. If a number in a test can't be reached for a reason in the file format, stop and report it; don't lower it silently.
- [ ] **Step 4:** Same command: PASS, in under 30 s.
- [ ] **Step 5:** Commit `feat: read what a damaged vault still holds`.

### Task 6: Building the repaired vault

**Files:**
- Create: `packages/service/src/repair/rebuild.ts`, `packages/service/test/rebuild.test.ts`

**Interfaces:**
- Consumes: `Salvage`
- Produces: `rebuild(o: { salvage: Salvage | null; backup: string | null; target: string; appId: string; key?: Key; now: Date }): Omit<RepairSummary, 'damagedFile' | 'dismissed'>`

Rules:
1. Start from a copy of the backup, migrated to the current format, or from a new vault.
2. Drop the triggers. A table read completely replaces the backup's rows. An incomplete one is laid over them by primary key. Rows go in by old rowid, because `events` relies on arrival order. Only columns both sides have are copied.
3. If `memories` was incomplete, remove those with a readable `deleted` event newer than the backup. If `events` was incomplete too, memories found only in the backup go in `maybeDeleted`. All found only in the backup go in `fromBackup`.
4. `lost`: memories with a readable `written` event, no `deleted` event, and no row. `lostAtLeast`: `memories` or `events` was incomplete.
5. Delete rows whose memory is gone (`PRAGMA foreign_key_check`), restore the triggers, rebuild the search index, fill empty fingerprints, add the `repairs` row and a `repaired` event holding only its id.
6. `integrity_check` must say ok, or throw and delete the target.

- [ ] **Step 1: Failing tests**

```ts
test('the newer version of a memory wins over the backup', ...);
test('a memory lost in the file comes from the backup and is listed', ...);
test('a memory deleted after the backup stays deleted', ...);             // tablePage damage, events whole
test('with the event log damaged too, possible deletions are listed', ...);
test('an unlinked link and a reset setting stay gone', ...);              // their tables were complete
test('links, lesson state, experiences and associations survive', ...);
test('search finds every kept memory by title', ...);
test('no backup: what is readable is kept and the rest counted', ...);
test('nothing readable: the backup is used and the summary says so', ...);
test('a target that fails its check is thrown away', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/rebuild.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** by the rules above.
- [ ] **Step 4:** Same command: PASS.
- [ ] **Step 5:** Commit `feat: build a repaired vault from the damaged one and its backup`.

### Task 7: Repairing by itself

**Files:**
- Create: `packages/service/src/repair/repair.ts`, `packages/service/test/repair.test.ts`
- Modify: `main.ts`, `rpc/dispatch.ts`, `rpc/core.ts` (`hello.repaired`), `housekeeping/housekeeping.ts` (repair after a failed check; clearing old damaged files), protocol `methods.ts`

**Interfaces:**
- Consumes: `swapIn`, `salvage`, `rebuild`, `newestGoodBackup`, `damagedFiles`
- Produces:
  - `isDamage(error: unknown): boolean`
  - `openOrRepair(path: string, appId: string, o: { key?: Key; now: Date; notice: Notice }): Promise<OpenVault>`, used by `main.ts` in place of `openVault`
  - `repairOpen(ctx: Ctx, now: Date, notice: Notice): Promise<void>`: closes, repairs, puts the new connection in `ctx` as `restoreBackup` does
  - `type Notice = (state: 'started' | 'finished') => Promise<void>`: writes `{"jsonrpc":"2.0","method":"repair","params":{"state":"started"}}` to stdout and resolves once it is flushed
  - `Ctx` gains `readOnlyReason?: 'newer_format' | 'repeated_damage'`
  - `hello` result gains optional `repaired: { at, kept, lost } | null`: the newest one not dismissed

Deciding, in order: another app or a newer format → as today. File missing → as today. Two of this vault's damaged files younger than 7 days → no repair: open read-only if possible, else error 1010 with reason `repeated_damage`. Free space below 3 × (vault + write log) plus the backup → error naming the bytes needed, nothing moved. With a key that doesn't open the file: repair only if it opens a backup or the file with its kept head. Without a key and not a plain file: repair only if the kept head makes it readable. Otherwise repair.

In the dispatcher: a handler that throws damage starts one repair, then the same call runs once more. If that throws damage again, it is an error. Calls that come in meanwhile wait.

- [ ] **Step 1: Failing tests** through the real service process, each kind of damage, plain and with a key

```ts
test('a damaged vault opens, repaired', ...);                         // hello.repaired.kept > 0; memory.write then works
test('damage met by a call is repaired and the call answers', ...);   // hurt while closed so that only one title's page is bad
test('damage found by the daily check is repaired', ...);
test('a wrong key is still KEY_WRONG, and no file changes', ...);     // folder listing and hashes equal
test('no key on an encrypted vault with old plain backups changes nothing', ...);
test('a missing file starts a new vault, as before', ...);
test('the third damage in 7 days opens read-only and says so', ...);  // health.status.blocked === 'repeated_damage'
test('too little space moves nothing and names the space', ...);      // injected free-space function
test('a damaged format 4 vault is repaired on the first start', ...);
test('two vaults in one folder do not share backups or limits', ...);
test('busy, full and i/o errors never start a repair', ...);
test('damaged files over 90 days, and beyond three, are removed', ...);
```

- [ ] **Step 2:** Run `npx vitest run packages/service/test/repair.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** A repair is also added to the log as one line with counts only. The read-only message in `dispatch.ts` follows `readOnlyReason`.
- [ ] **Step 4:** Run `npx vitest run packages/service`, then again with `HYPERSYNAPSE_TEST_KEY=1`: PASS. Build the program and run the smoke test, with one new case that repairs a wiped start.
- [ ] **Step 5:** Commit `feat: a damaged vault repairs itself`.

### Task 8: Both clients wait for a repair

**Files:**
- Modify: `packages/client-ts/src/rpc.ts`, `packages/client-ts/src/process.ts`, `packages/client-py/hypersynapse_client/process.py`, `aio.py`, `vault.py`
- Test: `packages/client-ts/test/client.test.ts`, `packages/client-py/tests/test_process.py`

**Interfaces:**
- Produces: option `onRepair?: (state: 'started' | 'finished') => void`; Python `on_repair`. `RpcChannel.pause()` and `resume()`: all timers stop, then start again in full. A repair that runs longer than 15 minutes resumes them.

- [ ] **Step 1: Failing tests**, the same five in both clients, against a fake service

```
a call waits through a repair longer than its timeout            (timeout 300 ms, repair 900 ms: the call answers)
the first hello waits too
onRepair hears started, then finished; an error in it breaks nothing
a service that dies during a repair fails its calls at once
closing during a repair, with the real service: the next start has every memory
```

- [ ] **Step 2:** Run `npx vitest run packages/client-ts/test/client.test.ts` and the Python file. Expected: FAIL with "timed out".
- [ ] **Step 3: Implement.** Also check that the 0.8.0 client ignores the new line: `git show v0.8.0:packages/client-ts/src/rpc.ts` returns early without a numeric id; the Python one gets a test with an id-less message.
- [ ] **Step 4:** Both suites: PASS.
- [ ] **Step 5:** Commit `feat: calls wait for a repair instead of timing out`.

### Task 9: What the user sees

**Files:**
- Create: `packages/ui/src/views/repair.ts`, `packages/ui/test/repair.test.ts`
- Modify: `packages/ui/src/views/catchup.ts`, `settings.ts`, `detail.ts`, `timeline.ts`, `styles.css`

**Interfaces:**
- Consumes: `healthStatus`, `checkHealth`, `dismissRepair`
- Produces: `repairCard(summary: RepairSummary, o: { open(ids: string[]): void; dismiss(): void }): HTMLElement`

Use the `ui-ux-pro-max` skill for the look. No animation. Exact text:

- `Repaired today at 14:02` / `1,204 memories kept. 2 could not be recovered.` With `lostAtLeast`: `At least 2 could not be recovered.` With none lost: `Nothing was lost.`, or with `lostAtLeast`, `No losses found, but some of the file could not be read.`
- `3 came from the backup of 22 December, so later changes to them may be missing.`
- `4 memories may be ones you had deleted. Look through them.`
- Buttons `Show them`, `Show the damaged file` (shows its full path, and `It holds your memories. It is removed after 90 days, or you can delete it now.`), `Dismiss`.
- Settings: `Last checked today: healthy`, a `Check now` button, and `checked` or `not checked` beside each backup.
- Blocked: `This vault was damaged again after two repairs in a week. The disk may be failing. Copy the vault folder to another disk. Until then the vault is read-only.`
- A damaged memory: `The text of this memory is damaged, so the app doesn't use it. Edit it to put it right.`

- [ ] **Step 1: Failing tests** in jsdom: each text above for its case, singular and plural (`1 memory kept`), the buttons call their function, the card is a `region` with a name, a dismissed repair is gone, memory text is shown as text and never as HTML.
- [ ] **Step 2:** Run `npx vitest run packages/ui/test/repair.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run `npx vitest run packages/ui`: PASS, with one real-browser case that opens the window on a repaired vault. Look at a picture of it in light and dark, wide and 400 px.
- [ ] **Step 5:** Commit `feat: the vault window shows repairs and the vault's health`.

### Task 10: The torture test

**Files:**
- Create: `scripts/torture.mjs`, `packages/service/test/torture.test.ts` (short run), `docs/stability.md`
- Modify: `package.json` (`"torture": "node scripts/torture.mjs"`), `.github/workflows/checks.yml`

**Interfaces:**
- `npm run torture -- [--seed N] [--kills 500] [--damage 500] [--part kills|full|damage|cuts] [--jobs N]`. Exit code 1 on any failure, printing the seed and round that repeats it. Results as JSON in `tmp/torture-<seed>.json`. Work is spread over half the processors.

Each round keeps its own list of what the service confirmed, and checks:
1. every confirmed write is there (kills, full disk);
2. the vault opens;
3. every memory an independent reader finds in the damaged file is in the repaired one;
4. nothing deleted is back unless it is in `maybeDeleted`;
5. the damaged original is in `damaged/`, byte for byte.

Kills land at random moments in writes, housekeeping, backup, restore and repair. Full disk: `PRAGMA max_page_count` everywhere, and on Linux a `tmpfs` of 16 MB. Cuts: the vault and its write log are cut at random places.

- [ ] **Step 1: Failing test:** the short run (20 kills, 40 damages, 10 full, 10 cuts, seed 1) reports zero failures within 60 s, and a deliberately broken check (an injected lost write) is reported as a failure. Expected: FAIL, no script.
- [ ] **Step 2: Implement.** The independent reader is a few lines in the script, not `salvage.ts`.
- [ ] **Step 3:** Run the short test: PASS. Then `npm run torture` in the background, plain and with a key. Every failure is a bug: write a test for it in the owning task's file, fix it, run again with the same seed.
- [ ] **Step 4:** Write `docs/stability.md`: version, seed, command, computer type, a table of rounds and results, and the limit from the spec: killing a program is not the same as cutting the power. Put only measured numbers in it.
- [ ] **Step 5:** Commit `test: a torture test, and its results`.

### Task 11: Guide, version and a release ready to approve

**Files:**
- Modify: `docs/integration.md` (new section on damage and repair; damaged files hold the user's memories; error reasons; `onRepair`), `README.md`, `SECURITY.md` if it lists files that hold memories, `CHANGELOG.md`, and version 0.9.0 in the root, `client-ts`, `protocol`, `service` and `ui` `package.json`, `package-lock.json`, `service/src/rpc/core.ts`, `client-py/pyproject.toml`, `client-py/hypersynapse_client/__init__.py`, the README badges (version, protocol 1.6.0)

- [ ] **Step 1:** Write the guide and the changelog. Say that a vault opened by 0.9.0 becomes format 5, which 0.8.0 opens read-only.
- [ ] **Step 2:** `git grep -n "0\.8\.0\|1\.5\.0"`: only history is left.
- [ ] **Step 3:** Run types, all TypeScript tests (also with `HYPERSYNAPSE_TEST_KEY=1`), the Python tests, the 50,000 and 100,000 tests alone, and `npm run release` with the smoke test. Independent parts side by side. Expected: all PASS.
- [ ] **Step 4:** Upgrade check: a vault made by the released 0.8.0 program opens in the new one with every memory, and is healthy.
- [ ] **Step 5:** Commit `chore: release 0.9.0`. Update the code graph outside the repo. Stop: merging, pushing, tagging and publishing wait for the owner.
