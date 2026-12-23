# Vault hygiene: retention, deletion, backups, settings — design

Date: 2026-12-22. Status: draft for owner approval (builder check done). Project 1 of 4 on the road to "a good place" (then
per-app settings, second-app readiness, public readiness).

## 1. Intent

HyperSynapse is a memory vault any app can plug in. The owner's own apps use it now, and the repo will go public
later. A vault must look after itself for years without the host app doing the housekeeping: it must not
fill up with near-identical, never-used memories, and losing the one SQLite file must not lose everything
the app learned.

Why now: VY writes an episode on every turn and logs every recall, so a vault grows without bound. The only
backup HyperSynapse makes today is the one taken just before a format migration.

## 2. Goals

- **Retention:** low-value memories leave recall and the graph automatically, under rules each vault holds.
- **Deletion (opt-in):** memories the policy archived that stay unused for a set time are deleted for good.
- **Backups:** rolling, consistent copies of the vault with no host code, and a restore the user can run.
- **Consolidation:** the host's model can turn a group of old episodes into one lesson or summary before
  they're archived, so the knowledge survives.
- **Settings:** the vault stores its own retention and backup settings; the host sets defaults, the user
  sees and changes them in the vault UI. Project 2 extends the same store.
- Recall events stop dominating the event log.

## 3. Non-goals

- HyperSynapse judging meaning or running a model (unchanged rule): grouping uses links and host vectors only.
- Off-site or cloud backups, encryption of backups.
- The other per-app settings (budgets, recall weights): project 2.
- A Python client or Mac/Linux builds: projects 3 and 4.

## 4. Anti-goals (failure even if it works)

- A protected memory (rule, preference, lesson, goal, or anything trusted from the user) is archived or
  deleted automatically.
- A sweep or a deletion leaves no record of what happened and why.
- Retention removes something that is still in use (recalled, marked helpful, or linked from a protected
  memory).
- A restore loses the vault as it was just before the restore.
- Housekeeping blocks or slows ordinary calls noticeably (a sweep must not hold the write lock for long; the
  daily backup may pause calls for about a second, see 7.2).

## 5. Constraints

- One service process per vault, JSON-RPC over stdio, `node:sqlite`, no extra native modules.
- Hosts keep the service running for hours (VY: all day) or start it briefly; both must work.
- Spec anti-goals still hold. The spec's "nothing is silently deleted" (9.5) is amended: deletion happens
  only under a setting the owner turned on, is recorded as a tombstone event, and is visible in the timeline.
- A read-only vault (newer format) is never swept and never written; it may still be backed up.
- Format change: one migration (settings and sweep bookkeeping), with the usual pre-migration backup.

## 6. Approaches considered

**Old, low-value memories** (owner picked: archive under per-vault rules, plus opt-in deletion).
- Leave everything, rank old memories lower: keeps the clutter in the graph, timeline and file.
- Only a person or the model archives: never actually happens at scale.
- Automatic archiving under per-vault rules, reversible and logged, with opt-in deletion on top: chosen.

**Backups** (owner picked C).
- A: HyperSynapse backs itself up on a schedule. B: the host calls "back up" when it likes (every app must
  remember). C: A, with the host and user able to tune or switch it off: chosen.

**Where settings live** (owner picked B).
- A: passed by the host on every open (the UI can't show or change them). B: stored in the vault, host
  provides defaults, user changes them in the vault UI: chosen.

## 7. Design

### 7.1 Settings

Stored in the vault (a `settings` table, key → JSON value). Every key has a built-in default.

| Key | Default | Meaning |
|---|---|---|
| `retention.enabled` | `true` | Run the archive sweep. |
| `retention.kinds` | `["episode", "source"]` | Kinds the sweep may archive. Protected kinds are refused. |
| `retention.archiveAfterDays` | `90` | Minimum age since the memory was last *used*. |
| `deletion.enabled` | `false` | Hard-delete archived memories that stay unused. |
| `deletion.afterDays` | `180` | Days a memory must stay archived and unused before deletion. |
| `deletion.kinds` | `["episode", "source"]` | Kinds deletion may remove (of those the policy archived). Protected kinds are refused. |
| `events.compactRecallsAfterDays` | `30` | Fold older `recalled` events into daily counts. `0` = never. |
| `backup.enabled` | `true` | Make scheduled backups. |
| `backup.keepDaily` | `7` | Daily copies kept. |
| `backup.keepWeekly` | `4` | Weekly copies kept (the newest backup of each ISO week). |

- **Protected, always:** kinds `rule`, `preference`, `lesson`, `goal` (whatever their origin or trust,
  so a model-written lesson is protected at once); any memory with `origin: user` or `trust: trusted`; any
  memory with an incoming link from a protected memory, *except* `derived_from` and `learned_from` links.
  Those two mean "the knowledge now lives in the linking memory", so the source may be archived: this is
  what lets consolidation and VY's lesson-from-episode pattern clean up episodes. *(Builder-check call.)*
  No setting can change this; a settings write that names a protected kind is refused with
  `INVALID_PARAMS`.
- **"Used"** means: written or revised, recalled, given feedback, or linked to, whichever is latest. The
  sweep computes it from `updated_at`, `last_recalled_at`, `helpful_count > 0` (never swept), and the newest
  link touching the memory.
- **Host defaults:** `createVault({ ..., defaults: { 'retention.archiveAfterDays': 30, ... } })`. The client
  sends them with `settings.defaults` after `hello`. Each stored key records its source (`host` or `user`).
  A host default replaces a value whose source is `host` (so a new app release can change its defaults) but
  never one whose source is `user`. Clearing a user value in the UI returns the key to the host or built-in
  default. *(Builder-check call.)*
- **Methods:** `settings.get` (model and user scope, read-only) returns every key with its value and
  whether it is the built-in default, a host default or a user choice; `settings.set` (user scope) changes
  keys; `settings.defaults` (user scope, used by the client) as above.
- Validation: days ≥ 1 (deletion ≥ 7), keep counts 0–100, kinds from `KINDS` minus protected ones.

### 7.2 Housekeeping schedule

- One `housekeeping` run when the vault opens (after the handshake, so start-up is not delayed) and then
  every 24 h while the service runs. A run: backup (if due) → archive sweep → deletion sweep → event
  compaction.
- Each sweep step works in batches of at most 500 memories per transaction, yielding between batches, so
  ordinary calls interleave. The backup is one `VACUUM INTO` call and runs on the main thread: on a large
  vault it may hold calls for about a second, once a day, and that is accepted. The 100 ms bound in section 8
  covers the sweeps, not the backup. *(Builder-check call: a worker thread is not worth its lifecycle cost
  around restore, shutdown and the lock.)*
- A run is skipped on a read-only vault except for the backup.
- `housekeeping.run` (user scope) runs it now and returns what it did; `housekeeping.status` (user scope)
  returns the last run's time and counts and the next run's time.
- The last run time is stored in the vault, so a host that starts the service every few minutes does not
  sweep each time: a run happens only if 24 h have passed since the last one (backup has its own due check).

### 7.3 Archive sweep

- Candidates: `status: active`, kind in `retention.kinds`, not protected, never marked helpful, last used
  more than `retention.archiveAfterDays` ago.
- Each is archived with a revision: actor `policy` (new actor value), reason
  `archived by retention policy: unused for N days`.
- One `swept` event per run (new event type) with the counts and the ids archived, not one per memory.
  The timeline shows it as one entry, clickable to the list.
- `housekeeping.undo({ sweepId })` (user scope) restores every memory a sweep archived that is still
  archived, recording a user revision on each. Available until those memories are deleted.

### 7.4 Deletion sweep (only when `deletion.enabled`)

- Candidates: `status: archived` **by the policy** (the latest status revision has actor `policy`, from a
  sweep or a consolidation), kind in `deletion.kinds`, not protected, archived more than `deletion.afterDays`
  ago and not used since. A memory a person archived is never deleted automatically: archiving by hand stays
  a reversible "put away", and Delete remains the way to remove something for good. *(Owner decision.)*
- Deleted with the existing hard delete: memory, revisions, links and vectors go; a content-free tombstone
  `deleted` event stays, with `data.reason: 'retention policy'`.
- One `swept` event per run records the count of deletions (ids only, no content).
- Not undoable in the vault. The backups keep the memory until they rotate out (about 4 weeks by default);
  the settings panel says so next to the switch.
- Turning deletion on in the UI asks for confirmation and shows how many memories the next run would delete.

### 7.5 Event compaction

- `recalled` events older than `events.compactRecallsAfterDays` are replaced by one `recalls_compacted`
  event per day (new event type) holding the count and the distinct memory ids recalled that day.
- Memory recall counters (`recall_count`, `last_recalled_at`) are untouched; nothing else is compacted.

### 7.6 Backups

- Location: a `backups` folder next to the vault file (`<vault dir>/backups/`), named
  `<vault name>-<UTC stamp>.db`. Taken with `VACUUM INTO`, which gives a consistent copy while serving.
- Due when the newest backup is more than 24 h old. Rotation keeps the newest `keepDaily` daily copies and
  the newest backup of each of the last `keepWeekly` ISO weeks; older files are deleted. Pre-migration
  backups (`.bak-*`) are never rotated away.
- A failed backup (disk full, permissions) is logged, recorded in `housekeeping.status`, shown as a warning
  in the UI, and never fails the vault.
- `backup.now` (user scope) takes one immediately. `backup.list` (user scope) returns the files with time
  and size.
- `backup.restore({ file })` (user scope): the service checks the file is a HyperSynapse vault for this app,
  copies the current vault to `backups/<name>-before-restore-<stamp>.db`, closes its connection, replaces
  the vault file with the backup, reopens (running migrations if the backup is older), and answers. Calls
  that arrive during the swap wait. The restore is recorded as an event in the restored vault.

### 7.7 Consolidation (host-driven)

- `retention.candidates({ limit, minGroupSize })` (model scope, read-only): old unused episodes that the
  next sweep would archive, grouped by what they share. Groups come first from links (same `part_of` goal
  or `about` entity), then, if the host stored vectors, by vector similarity (cosine ≥ 0.8). HyperSynapse does not
  judge meaning; it only groups.
- `retention.consolidate({ summary, sourceIds })` (model scope): writes the summary as a new memory (model
  origin, so untrusted, normally kind `lesson` or `knowledge`), links it `derived_from` each source, and
  archives the sources with actor `policy` and reason `consolidated into <id>`. One transaction.
- The summary is a new memory, so it is protected only once the user confirms it (a lesson is protected
  by kind).

### 7.8 Vault UI

- **Settings panel** (new): every key above with its value and where it came from (default, app, you);
  edits call `settings.set`. Deletion has its own switch with the warning and the count preview.
- **Housekeeping section** in the settings panel: last run, next run, counts, warnings, "Run now",
  "Back up now", the backup list with "Restore" (confirms, names the before-restore copy it will make).
- **Timeline:** a `swept` event shows "Retention archived 120 memories" and opens the list with "Undo";
  `recalls_compacted` shows "Recalls on this day: 340" under the Show recalls toggle.

### 7.9 Protocol changes

- New methods: `settings.get`, `settings.set`, `settings.defaults`, `housekeeping.run`,
  `housekeeping.status`, `housekeeping.undo`, `backup.now`, `backup.list`, `backup.restore`,
  `retention.candidates`, `retention.consolidate`.
- New revision actor `policy`; new event types `swept`, `recalls_compacted`, `restored`.
- Client: `createVault` gains `defaults`; `userApi`/`modelApi` gain the methods by scope; docs regenerated.
- Additive only; protocol version goes to 1.1.0. An older client keeps working.

## 8. Testing

- Protection: no setting or sweep can archive or delete a protected memory (each rule above has a test).
- Sweep: thresholds, "used" signals, batching, one event per run, undo restores exactly that sweep.
- Deletion: off by default; on, deletes only eligible archived memories, leaves tombstones, counts match the
  preview.
- Backups: due check, rotation keeps the right files, pre-migration backups kept, failure does not break the
  vault, restore round trip keeps a before-restore copy and leaves a working vault.
- Settings: built-in vs host vs user precedence; host defaults never overwrite user choices.
- Scale: a seeded vault of 50,000 memories sweeps without blocking a concurrent recall for more than 100 ms.
- UI: settings panel, deletion confirmation with preview, timeline entries, undo, restore confirmation.

## 9. Left to the builder

- Table layout for settings and sweep bookkeeping, and the migration.
- Exact batch size and yield mechanism.
- Backup file naming details and how calls are held during a restore.
- Grouping algorithm details within the rules above.
- UI layout within the existing design language.
