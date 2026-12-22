# Vault Hygiene Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Vaults look after themselves: per-vault settings, automatic archiving of unused episodes and sources, opt-in deletion of what the policy archived, recall-event compaction, rolling backups with restore, host-driven consolidation, and the UI for all of it.

**Architecture:** A new format-2 migration adds a `settings` table, a `sweeps` table and a `last_used_at` column. A `housekeeping` module in the service runs backup → archive sweep → deletion sweep → compaction on open and every 24 h, in batches of 500 per transaction. New protocol methods are additive (protocol 1.1.0). The client passes host defaults after `hello`. The UI gets a Settings view.

**Tech Stack:** TypeScript, Node ≥ 25.5, `node:sqlite`, zod 4, vitest (+ jsdom for UI), Cytoscape (unchanged).

**Spec:** `docs/superpowers/specs/2026-12-22-vault-hygiene-design.md` (approved 2026-12-22). Read it with this plan; section numbers below (§7.1 …) refer to it.

## Global Constraints

- Protected, always: kinds `rule`, `preference`, `lesson`, `goal`; `origin: user`; `trust: trusted`; incoming link from a protected memory except `derived_from` and `learned_from`.
- Settings defaults: `retention.enabled` true, `retention.kinds` ["episode","source"], `retention.archiveAfterDays` 90, `deletion.enabled` false, `deletion.afterDays` 180, `deletion.kinds` ["episode","source"], `events.compactRecallsAfterDays` 30, `backup.enabled` true, `backup.keepDaily` 7, `backup.keepWeekly` 4.
- Validation: days ≥ 1, `deletion.afterDays` ≥ 7, keep counts 0–100, `events.compactRecallsAfterDays` ≥ 0 (0 = never), kinds from `KINDS` minus protected; violations → `INVALID_PARAMS` (-32602).
- Deletion only takes memories whose latest status revision has actor `policy`.
- Sweeps: ≤ 500 memories per transaction, yield to the event loop between batches; never run on a read-only vault (backup still may).
- One `swept` event per sweep run, not per memory. Revision actor `policy`; reasons `archived by retention policy: unused for N days`, `consolidated into <id>`.
- Backups: `<vault dir>/backups/<vault name>-<UTC stamp>.db` via `VACUUM INTO`; due when newest > 24 h old; `.bak-*` pre-migration files never rotated; a failed backup never fails the vault.
- Protocol changes additive only; `PROTOCOL_VERSION` 1.1.0; a 1.0.0 client still passes `hello`.
- Files edited from Python on Windows must be written in binary mode (no CRLF); repo files are LF.

## Review Focus

1. A host that starts the service for a few minutes at a time (start, call, quit, repeat) → housekeeping runs at most once per 24 h, backup at most once per 24 h (test in Task 7).
2. Memories imported from an old export (old `updated_at`) → not archived on the next sweep; import counts as use (test in Task 2).
3. A timestamp in the future (clock skew, crafted import) → the memory is treated as used now, never archived early, no NaN (test in Task 2).
4. The backups folder cannot be written (read-only folder, disk full) → vault keeps serving, `housekeeping.status` reports the warning, UI shows it (test in Task 6).
5. `backup.restore` given a file from another app, a non-vault file or a path outside `backups/` → refused with nothing changed; a newer-format backup → refused (test in Task 6).

---

## File Structure

- `packages/protocol/src/constants.ts` — add actor `policy` (`ACTORS`), event types, `PROTECTED_KINDS`, `SETTING_DEFAULTS`, `FORMAT_VERSION` 2, `PROTOCOL_VERSION` 1.1.0.
- `packages/protocol/src/methods.ts` — new method schemas (§7.9).
- `packages/service/src/store/migrations.ts` — migration 1→2.
- `packages/service/src/settings/settings.ts` — settings store and handlers (new).
- `packages/service/src/retention/eligibility.ts` — protection and candidate queries (new).
- `packages/service/src/retention/sweep.ts` — archive sweep, undo, deletion sweep, preview (new).
- `packages/service/src/retention/compact.ts` — recall-event compaction (new).
- `packages/service/src/retention/consolidate.ts` — candidates and consolidate (new).
- `packages/service/src/backup/backups.ts` — backup, rotation, list, restore (new).
- `packages/service/src/housekeeping/housekeeping.ts` — run, status, scheduling (new).
- `packages/service/src/main.ts`, `rpc/core.ts`, `handlers.ts` — wiring, timer, reopen.
- `packages/service/src/memory/*.ts`, `recall/recall.ts`, `vault/transfer.ts` — maintain `last_used_at`.
- `packages/client-ts/src/apis.ts`, `process.ts` — `defaults`, new API methods.
- `packages/ui/src/views/settings.ts` (new), `timeline.ts`, `main.ts`, `bridge.ts`, `styles.css`.
- Docs: `docs/integration.md` (§ "Housekeeping and backups"), regenerated `docs/protocol.md` and schema.

---

### Task 1: Format 2, protocol additions, settings store

**Files:**
- Modify: `packages/protocol/src/constants.ts`, `packages/protocol/src/methods.ts`, `packages/service/src/store/migrations.ts`, `packages/service/src/rpc/core.ts`, `packages/service/src/handlers.ts`
- Create: `packages/service/src/settings/settings.ts`
- Test: `packages/service/test/settings.test.ts`, `packages/service/test/store.test.ts`

**Interfaces:**
- Produces: `SETTING_DEFAULTS` (frozen record, keys and values as in Global Constraints); `type SettingKey = keyof typeof SETTING_DEFAULTS`; `PROTECTED_KINDS = ['rule','preference','lesson','goal'] as const`; `ACTORS = ['user','model','import','policy'] as const`; event types + `'swept' | 'recalls_compacted' | 'restored'`.
- Produces (service): `getSettings(db): Record<SettingKey, unknown>`; `getSetting<K extends SettingKey>(db, key: K): (typeof SETTING_DEFAULTS)[K]`; `settingsHandlers(): Handlers` for `settings.get`, `settings.set`, `settings.defaults`.
- Produces (schema): table `settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('host','user')))`; table `sweeps(id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, data_json TEXT NOT NULL)`; column `memories.last_used_at TEXT` backfilled with `max(updated_at, coalesce(last_recalled_at, ''))`, index on `(status, kind, last_used_at)`; meta keys `housekeeping.lastRunAt`, `housekeeping.lastResult`.
- Method shapes: `settings.get` (model scope, read) `{}` → `{ items: Array<{ key, value, source: 'builtin'|'host'|'user' }> }`; `settings.set` (user) `{ values: Partial<Record<SettingKey, unknown>>, clear?: SettingKey[] }` → same as get; `settings.defaults` (user) `{ values: Partial<Record<SettingKey, unknown>> }` → same as get.

- [ ] **Step 1: Write failing tests** in `settings.test.ts`:
  - `built-in defaults when nothing is stored` → every `SETTING_DEFAULTS` key, source `builtin`.
  - `host defaults fill and replace host values but never user values` → defaults `{ 'retention.archiveAfterDays': 30 }` → 30/host; set by user 45 → defaults 60 → stays 45/user; clear → 60/host.
  - `protected kinds are refused` → `settings.set({ values: { 'retention.kinds': ['episode','lesson'] } })` throws -32602; `deletion.afterDays: 3` throws; `backup.keepDaily: 101` throws.
  - In `store.test.ts`: `a format-1 vault migrates to 2 with a backup and last_used_at backfilled`.
- [ ] **Step 2: Run** `npx vitest run packages/service/test/settings.test.ts packages/service/test/store.test.ts` → FAIL (module missing / format 1).
- [ ] **Step 3: Implement** constants (widen `RevisionSchema.actor` and the `actor` type of `setStatus`/`recordRevision` in `memories.ts` to `ACTORS`), method schemas (validate values per key with a zod object built from `SETTING_DEFAULTS`), migration 1→2, `settings.ts`; register handlers; add `settings.get` to `READ_METHODS`; `PROTOCOL_VERSION` 1.1.0 and confirm `hello` in `rpc/core.ts` still accepts client `1.0.0` (same major) — add a test `a 1.0.0 client passes hello` to `packages/service/test/rpc.test.ts`.
- [ ] **Step 4: Run** the same tests plus `npm test` → all PASS; `npm run schema && npm run docs`.
- [ ] **Step 5: Commit** `feat(service): format 2, settings store, protocol 1.1.0`.

### Task 2: Keep `last_used_at`, protection and candidate queries

**Files:**
- Modify: `packages/service/src/memory/memories.ts`, `memory/links.ts`, `recall/recall.ts`, `vault/transfer.ts`
- Create: `packages/service/src/retention/eligibility.ts`
- Test: `packages/service/test/eligibility.test.ts`

**Interfaces:**
- Consumes: `getSetting` (Task 1).
- Produces: `markUsed(db, ids: string[], at: Date): void`; `isProtected(db, id: string): boolean`; `archiveCandidates(db, now: Date, limit: number): string[]`; `deletionCandidates(db, now: Date, limit: number): string[]` (both honour current settings and return ids oldest-first).

- [ ] **Step 1: Write failing tests**:
  - `write, revise, recall, feedback, link and import all set last_used_at` (one assertion each; import sets it to the import time, not the memory's own dates).
  - `a future timestamp counts as used now` → import a memory with `updatedAt` in 2099; its `last_used_at` equals the import time; `archiveCandidates` at import + 89 days excludes it, at import + 91 days includes it; recall scores stay finite.
  - `protection` table test: rule / preference / lesson / goal (model-written untrusted lesson included) / origin user / trusted / linked `about` from a lesson → protected; linked `derived_from` or `learned_from` from a lesson → not protected.
  - `archiveCandidates` → only active, retention kinds, unprotected, `helpful_count = 0`, unused > 90 days; respects a changed `retention.archiveAfterDays`; empty when `retention.enabled` is false.
  - `deletionCandidates` → only archived whose latest status revision actor is `policy`, kind in `deletion.kinds`, archived and unused > 180 days; a hand-archived episode never; empty when `deletion.enabled` false.
- [ ] **Step 2: Run** `npx vitest run packages/service/test/eligibility.test.ts` → FAIL.
- [ ] **Step 3: Implement.** `last_used_at` = `min(max(existing, event time), now)`; set inside the existing transactions of each path. Candidate queries are single SQL statements using the index from Task 1; protection is a `NOT EXISTS` over links from protected sources excluding the two link types.
- [ ] **Step 4: Run** the file and `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(service): last_used_at and retention eligibility`.

### Task 3: Archive sweep and undo

**Files:**
- Create: `packages/service/src/retention/sweep.ts`
- Test: `packages/service/test/sweep.test.ts`

**Interfaces:**
- Consumes: `archiveCandidates`, `setStatus` (memories.ts, actor `policy`), `appendEvent`.
- Produces: `runArchiveSweep(ctx, now: Date): Promise<{ sweepId: string | null; archived: number }>`; `undoSweep(ctx, sweepId: string): { restored: number }`; handler `housekeeping.undo` `{ sweepId }` → `{ restored }` (user scope).

- [ ] **Step 1: Write failing tests**:
  - `archives eligible memories with a policy revision and one swept event` → 3 eligible, 1 protected, 1 recent → `archived: 3`; each revision `{ actor: 'policy', reason: 'archived by retention policy: unused for 90 days' }`; exactly one `swept` event with `data: { kind: 'archive', count: 3, ids }`; a row in `sweeps`.
  - `nothing eligible → no event, sweepId null`.
  - `1,200 eligible are archived in batches of at most 500` → spy on `tx` count ≥ 3, all archived.
  - `undo restores exactly that sweep's still-archived memories` → one restored by hand first; undo returns `restored: 2`, user revisions recorded; memories from another sweep untouched.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (yield with `await new Promise(setImmediate)` between batches). **Step 4: Run** file + `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(service): retention archive sweep and undo`.

### Task 4: Deletion sweep and preview

**Files:**
- Modify: `packages/service/src/retention/sweep.ts`
- Test: `packages/service/test/sweep.test.ts`

**Interfaces:**
- Consumes: `deletionCandidates`, existing `deleteMemory` internals.
- Produces: `runDeletionSweep(ctx, now: Date): Promise<{ sweepId: string | null; deleted: number }>`; `previewDeletion(ctx, now: Date): { count: number }`; handler `housekeeping.previewDeletion` `{}` → `{ count }` (user scope, read; add to `READ_METHODS`). `previewDeletion` computes as if `deletion.enabled` were true, so the UI can show it before the switch is on.

- [ ] **Step 1: Write failing tests**:
  - `off by default: nothing deleted`.
  - `on: deletes only policy-archived memories unused for 180 days, leaving tombstones` → `deleted` events with `data.reason: 'retention policy'`, no content; one `swept` event `{ kind: 'delete', count }` with ids only.
  - `a hand-archived episode is never deleted`.
  - `preview count equals what the next run deletes`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(service): opt-in deletion sweep with preview`.

### Task 5: Recall-event compaction

**Files:**
- Create: `packages/service/src/retention/compact.ts`
- Test: `packages/service/test/compact.test.ts`

**Interfaces:**
- Produces: `compactRecalls(ctx, now: Date): Promise<{ days: number; removed: number }>`.

- [ ] **Step 1: Write failing tests**:
  - `recalled events older than 30 days become one recalls_compacted event per day` → 5 events on day A, 2 on day B (both > 30 days old), 3 recent → 2 compacted events `data: { day, count, ids }` with counts 5 and 2 and distinct ids; the 3 recent untouched; other event types untouched; `recall_count` unchanged.
  - `0 disables compaction`.
  - `running twice changes nothing the second time`.
- [ ] **Step 2–4:** run → FAIL, implement (group by local-independent UTC day `substr(at,1,10)`), run → PASS.
- [ ] **Step 5: Commit** `feat(service): compact old recall events`.

### Task 6: Backups, rotation and restore

**Files:**
- Create: `packages/service/src/backup/backups.ts`
- Modify: `packages/service/src/main.ts`, `packages/service/src/rpc/core.ts` (expose a `reopen` capability like `requestShutdown`)
- Test: `packages/service/test/backups.test.ts`

**Interfaces:**
- Produces: `backupDir(vaultPath: string): string`; `takeBackup(ctx, vaultPath, now: Date): { file: string; bytes: number }`; `backupDue(vaultPath, now: Date): boolean`; `rotateBackups(vaultPath, keepDaily: number, keepWeekly: number): { removed: string[] }`; `listBackups(vaultPath): Array<{ file: string; at: string; bytes: number; kind: 'scheduled'|'before-restore'|'pre-migration' }>`; handlers `backup.now` `{}` → `{ file, bytes }`, `backup.list` `{}` → `{ items }` (read), `backup.restore` `{ file }` → `{ restoredFrom, savedCurrentAs }` (all user scope).
- Restore contract: `file` must be a name returned by `backup.list` (no paths); the file must open as an Engram vault with this `appId` and format ≤ current; then the service copies the live vault to `<name>-before-restore-<stamp>.db`, closes, replaces the file (and removes stale `-wal`/`-shm`), reopens through `openVault` (migrating if older) and swaps `ctx.db`. Calls arriving during the swap wait on a promise the dispatcher awaits.

- [ ] **Step 1: Write failing tests**:
  - `takeBackup writes a consistent copy into backups/` → opens as a vault with the same memory count.
  - `due only when the newest scheduled backup is over 24 h old`.
  - `rotation keeps 7 daily and the newest of each of 4 ISO weeks, never .bak-*` → seed 40 files with stamps across 6 weeks; assert the exact survivors.
  - `an unwritable backups folder fails the backup, not the vault` → backups path occupied by a file; `takeBackup` throws a `VaultError`; recall still works (Review Focus 4).
  - `restore round trip` → write A, backup, write B, restore → A present, B absent, a `before-restore` file contains B, a `restored` event exists, subsequent writes work.
  - `restore refuses other-app, non-vault, newer-format and path-like names, changing nothing` (Review Focus 5).
- [ ] **Step 2–4:** run → FAIL, implement, run file + `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(service): rolling backups and restore`.

### Task 7: Housekeeping run, status and schedule

**Files:**
- Create: `packages/service/src/housekeeping/housekeeping.ts`
- Modify: `packages/service/src/main.ts`, `packages/service/src/handlers.ts`
- Test: `packages/service/test/housekeeping.test.ts`, `packages/service/test/main.test.ts`

**Interfaces:**
- Consumes: Tasks 3–6.
- Produces: `runHousekeeping(ctx, vaultPath, now: Date, opts?: { force?: boolean }): Promise<HousekeepingResult>` where `HousekeepingResult = { at: string; skipped: boolean; backup: { file: string } | { error: string } | null; archived: number; deleted: number; compactedDays: number; warnings: string[] }`; `housekeepingStatus(ctx, vaultPath): { lastRun: HousekeepingResult | null; nextRunAt: string | null; warnings: string[] }`; handlers `housekeeping.run` `{}` (forces) and `housekeeping.status` `{}` (read), user scope. Results stored in meta `housekeeping.lastRunAt` / `housekeeping.lastResult`.
- Schedule in `main.ts`: after the first response to `hello` is written, call `runHousekeeping` (not forced), then `setInterval` 24 h, `unref()`'d; errors are logged to stderr and stored as warnings, never fatal. Read-only vault: backup only.

- [ ] **Step 1: Write failing tests**:
  - `order is backup, archive, delete, compact, and results are stored`.
  - `a second run within 24 h is skipped unless forced` (Review Focus 1: simulate five open/run/close cycles in one hour → one real run, one backup).
  - `read-only vault: backup only, no writes`.
  - `a 50,000-memory vault sweeps while a concurrent recall answers within 100 ms` → seed 50,000 eligible episodes, start `runHousekeeping` with backup disabled, issue recalls every 20 ms, assert max latency < 100 ms. Mark the test with a 120 s timeout.
  - In `main.test.ts`: `the service runs housekeeping after hello` → spawn on a vault with an old eligible episode; after `hello`, poll `housekeeping.status` until `lastRun` is set; the episode is archived.
- [ ] **Step 2–4:** run → FAIL, implement, run files + `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(service): housekeeping schedule and status`.

### Task 8: Consolidation

**Files:**
- Create: `packages/service/src/retention/consolidate.ts`
- Test: `packages/service/test/consolidate.test.ts`

**Interfaces:**
- Consumes: `archiveCandidates`, `writeMemory`, `addLink`, `setStatus`, `vectorsFor`/`cosine` (embeddings.ts).
- Produces: handlers `retention.candidates` `{ limit?: number (1–50, default 10), minGroupSize?: number (≥ 2, default 3) }` → `{ groups: Array<{ basis: 'goal'|'entity'|'similarity'; anchorId: string | null; memoryIds: string[] }> }` (model scope, read); `retention.consolidate` `{ summary: { kind: 'lesson'|'knowledge'; title; body; tags? }; sourceIds: string[] (2–500) }` → `{ memory: Memory; archived: number }` (model scope).
- Grouping: link groups first (shared `part_of` → goal, shared `about` → entity), then remaining candidates with vectors greedily by cosine ≥ 0.8 to a group seed; a memory appears in one group only.

- [ ] **Step 1: Write failing tests**:
  - `groups by shared goal, then entity, then similarity` (vectors `[1,0]`, `[0.95,0.31]`, `[0,1]`).
  - `consolidate writes an untrusted model summary linked derived_from each source and archives them with the policy reason, in one transaction` → reason `consolidated into <id>`; summary `origin: model`, `trust: untrusted`.
  - `consolidate refuses protected or non-candidate sources and changes nothing` → -32602 or 1009 (`NOT_ALLOWED`) for a protected source; vault unchanged.
  - `the summary lesson is protected; its sources are not` (ties to Task 2's rule).
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** `feat(service): host-driven consolidation`.

### Task 9: Client

**Files:**
- Modify: `packages/client-ts/src/apis.ts`, `packages/client-ts/src/process.ts`
- Test: `packages/client-ts/test/client.test.ts`

**Interfaces:**
- Produces: `CreateVaultOptions.defaults?: Partial<Record<SettingKey, unknown>>` sent via `settings.defaults` right after each successful `hello` (start and every restart); `modelApi`: `settings`, `consolidationCandidates`, `consolidate`; `userApi`: `settings`, `setSettings`, `runHousekeeping`, `housekeepingStatus`, `undoSweep`, `previewDeletion`, `backupNow`, `listBackups`, `restoreBackup`.

- [ ] **Step 1: Write failing tests**:
  - `host defaults are applied on start and survive a restart without overwriting user choices`.
  - `modelApi exposes only model-scope additions` → `'restoreBackup' in modelApi` false; `'consolidate' in modelApi` true.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; `npm run build:client`.
- [ ] **Step 5: Commit** `feat(client): host defaults and housekeeping APIs`.

### Task 10: UI — Settings view, timeline entries

**Files:**
- Create: `packages/ui/src/views/settings.ts`
- Modify: `packages/ui/src/main.ts` (nav item "Settings"), `bridge.ts`, `views/timeline.ts`, `styles.css`
- Test: `packages/ui/test/settings.test.ts`, `packages/ui/test/timeline.test.ts`

**Interfaces:**
- Consumes: bridge functions for every Task 9 user method.
- Produces: `renderSettings(container: HTMLElement): Promise<void>`.
- Copy (exact): deletion switch label `Delete memories the retention policy archived after they stay unused`; warning `Deleted memories are gone from the vault. Backups keep them for about 4 weeks.`; confirm `Turn on deletion? The next run would delete N memories.`; sweep entry `Retention archived N memories`; deletion entry `Retention deleted N memories`; compacted entry `Recalls on this day: N`; restore confirm `Restore this backup? The current vault is saved first as <file>.`

- [ ] **Step 1: Write failing tests**:
  - `each setting shows its value and source, and saving calls settings.set`.
  - `turning deletion on shows the preview count and only saves after confirm`.
  - `Run now, Back up now and Restore call their methods; Restore confirms first`.
  - `a housekeeping warning is shown as an alert`.
  - Timeline: `a swept event opens its list with Undo, which calls housekeeping.undo`; `recalls_compacted appears only with Show recalls`.
  - `setting values are rendered as text` (a tag-like value never becomes HTML).
- [ ] **Step 2–4:** run → FAIL, implement with the existing `el`/`button` helpers, run `npx vitest run packages/ui/test` → PASS; `npm run build:ui`.
- [ ] **Step 5: Commit** `feat(ui): settings view and housekeeping timeline entries`.

### Task 11: Docs and final check

**Files:**
- Modify: `docs/integration.md`, `README.md`; regenerate `docs/protocol.md`, `packages/protocol/schema/protocol.json`

- [ ] **Step 1:** Add "Housekeeping and backups" to `docs/integration.md`: defaults option with an example, what is protected, the 24 h schedule, where backups live, the restore contract, consolidation flow with `modelApi.consolidationCandidates` / `consolidate`, and that the daily backup can pause calls for about a second.
- [ ] **Step 2:** `npm run schema && npm run docs && npm test && npm run typecheck` → all PASS, typecheck 0 errors, `tmp/` has no test folders left.
- [ ] **Step 3: Commit** `docs: housekeeping and backups`.
- [ ] **Step 4:** Update the Engram graph: `GRAPHIFY_OUT=F:\Claude\scratch\engram-graph\graphify-out GRAPHIFY_BACKEND=none graphify update F:\Projects\MemoryVault`.
