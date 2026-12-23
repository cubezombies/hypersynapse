# Encrypted Vaults (3a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An app can supply a key so its vault, write log and backups are unreadable without it; vaults without a key behave exactly as in v0.4.0.

**Architecture:** Replace `node:sqlite` with `better-sqlite3-multiple-ciphers` behind one adapter, `store/sqlite.ts`, for every vault. The key reaches the service as the first line of stdin and lives only in memory. An existing vault is encrypted by a one-shot service mode that works on a copy and swaps it in last.

**Tech Stack:** TypeScript, Node ≥ 25.5 (single executable), better-sqlite3-multiple-ciphers 13.2.0, zod 4, vitest.

**Spec:** docs/superpowers/specs/2026-12-22-any-app-design.md (§5.1, §5.2, §6). Python client, hosting and multi-vault guide are later plans.

## Global Constraints

- Dependency pinned exactly: `"better-sqlite3-multiple-ciphers": "13.2.0"`, in `packages/service` only.
- Only `packages/service/src/store/sqlite.ts` (and the checkpoint worker's source) loads the engine.
- Key: 32 bytes, as `Uint8Array` or 64 hex characters. Cipher: `sqlcipher`, raw key (`x'<hex>'`).
- The key never appears in arguments, environment variables, logs, errors, events, results or files.
- Protocol 1.3.0, additive. Vault format stays 3.
- New error codes: `KEY_REQUIRED: 1011`, `KEY_WRONG: 1012`, `NOT_ENCRYPTED: 1013`.
- The native file ships beside the program as `hypersynapse-sqlite.node`; it is never unpacked at run time.
- Recall ≤ 100 ms at 50,000 memories, with and without a key. Golden recall results unchanged.
- Commits end with the session's attribution line. No push or merge without the owner's word.

## Engine differences (measured 2026-12-22)

| Today (`node:sqlite`) | New engine | What to do |
|---|---|---|
| `db.isTransaction` | `db.inTransaction` | adapter exposes `isTransaction` |
| `?1`, `?2` bind positional arguments | throws | rewrite `associationsOf` with plain `?` |
| missing arguments bind NULL | throws | fix any caller the suite finds |
| `undefined` throws | binds NULL silently | adapter throws `TypeError`, as today |
| `.all()` on a write returns `[]` | throws | use `.run()` |
| writes allowed while iterating | throws | use `.all()` before writing |
| blobs are `Uint8Array` | `Buffer` | already copied by `fromBlob` |
| option `readOnly` | `readonly` | adapter maps it |
| foreign keys on | on | no change |

## Review Focus

1. The app crashes or is killed between sending the key and the service opening the vault, or sends an empty, short or non-hex first line: the service exits with a clear error that does not repeat the line (Task 4).
2. The service restarts by itself after a crash with an encrypted vault: it reopens without the app doing anything (Task 4).
3. Restoring an unencrypted backup into an encrypted vault, or one made with another key: refused, live vault unchanged (Task 3).
4. The disk fills or the process dies while encrypting an existing vault: the original opens as before, and a second attempt succeeds (Task 5).
5. The native file is missing, or belongs to another version: one plain sentence naming the file, not a stack trace (Task 2).

---

### Task 1: One adapter, new engine

**Files:**
- Create: `packages/service/src/store/sqlite.ts`
- Modify: `packages/service/package.json`, every `import … 'node:sqlite'` in `packages/service/src` and `test`, `store/db.ts`, `store/checkpointer.ts`, `backup/backups.ts`, `learning/associations.ts`
- Test: `packages/service/test/sqlite.test.ts`

**Interfaces:**
- Produces: `class Db { constructor(path: string, opts?: { readOnly?: boolean; key?: Key }); exec(sql: string): void; prepare(sql: string): Stmt; close(): void; readonly isTransaction: boolean }`; `Stmt { run(...args): { changes: number | bigint; lastInsertRowid: number | bigint }; get(...args): unknown; all(...args): unknown[]; iterate(...args): IterableIterator<unknown> }`; `type Key = string` (64 lower-case hex); `ENGINE_FILE = 'hypersynapse-sqlite.node'`.

- [ ] **Step 1: Write failing tests:** `binding undefined throws` (TypeError); `isTransaction follows BEGIN and COMMIT`; `readOnly refuses a write`; `a vault written by node:sqlite opens and keeps its rows` (write the file with `node:sqlite` in the test); `only the adapter loads the engine` (scan `src` for `node:sqlite` and the package name; allowed: `store/sqlite.ts`, `store/checkpointer.ts`).
- [ ] **Step 2:** `npx vitest run packages/service/test/sqlite.test.ts` → FAIL, module not found.
- [ ] **Step 3:** Install the dependency, write the adapter, replace every import, rewrite `associationsOf` with `?`.
- [ ] **Step 4:** Whole service suite → PASS, golden recall and both 50,000 tests included. Fix callers the stricter engine rejects; do not loosen the adapter.
- [ ] **Step 5:** Commit `refactor(service): one adapter over an encryption-capable engine`.

### Task 2: Packaging

**Files:**
- Modify: `packages/service/scripts/build-sea.mjs`, `store/sqlite.ts`, `store/checkpointer.ts`
- Test: `packages/service/test/sea.smoke.test.ts`

**Interfaces:**
- Produces: `dist/hypersynapse-sqlite.node` next to the executable; `loadEngine()` in `store/sqlite.ts`, which uses that file when running as a single executable (`node:sea` `isSea()`) and the package otherwise.

- [ ] **Step 1: Write failing tests:**
  - `the packaged program reports this repository's version`: `info.serviceVersion` equals `package.json`'s `version`.
  - `it runs from a folder holding only the program and its engine file`: copy both to an empty folder, write, recall, run housekeeping.
  - `a missing engine file is reported in one sentence`: copy only the program; `createVault` rejects with a message containing `hypersynapse-sqlite.node is missing`.
- [ ] **Step 2:** `npm run build:service`, run the file → FAIL.
- [ ] **Step 3:** Copy the prebuilt file for the current platform into `dist`. The checkpoint worker gets the engine file's path through `workerData`. Bundle the worker's source with esbuild if it needs the library.
- [ ] **Step 4:** Rebuild, run → PASS. Commit `build: ship the database engine beside the program`.

### Task 3: A key for the vault, its backups and upgrades

**Files:**
- Modify: `packages/protocol/src/errors.ts`, `store/db.ts`, `store/checkpointer.ts`, `backup/backups.ts`, `housekeeping/housekeeping.ts`, `packages/service/test/memHarness.ts`
- Test: `packages/service/test/encryption.test.ts`

**Interfaces:**
- Consumes: `Db`, `Key`.
- Produces: `openVault(path, appId, opts: { heldLock?, key?: Key })`; `OpenVault.key?: Key` (non-enumerable, so it never lands in a log or JSON); `isPlainVault(path): boolean` (first 16 bytes are `SQLite format 3\0`); `startCheckpointer(db, path, { key?, intervalMs? })`; test harness reads `HYPERSYNAPSE_TEST_KEY=1` to run any suite with a key.

- [ ] **Step 1: Write failing tests:**
  - `a keyed vault leaves nothing readable`: write a marker memory, take a backup, restore it, run housekeeping; no file under the vault's folder contains the marker or `SQLite format 3`.
  - `no key, wrong key and unneeded key are refused` with codes 1011, 1012, 1013; the file's bytes are unchanged each time and the lock is released.
  - `an older keyed vault upgrades, and its .bak copy is encrypted`.
  - `restoring a plain backup, or one with another key, is refused and the live vault still answers`.
  - `JSON.stringify and util.inspect of the open vault do not show the key`.
  - `50,000 memories with a key answer within 100 ms`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Set the key before any other statement on every connection.
- [ ] **Step 4:** `HYPERSYNAPSE_TEST_KEY=1 npx vitest run packages/service` and the same without → PASS. Commit `feat(service): encrypted vaults`.

### Task 4: Passing the key

**Files:**
- Modify: `packages/service/src/main.ts`, `rpc/server.ts`, `rpc/core.ts`, `packages/protocol/src/{constants,methods}.ts`, `packages/client-ts/src/{process,apis}.ts`
- Test: `packages/service/test/main.test.ts`, `packages/client-ts/test/encryption.test.ts`

**Interfaces:**
- Produces: service flag `--key-stdin`, first stdin line `{"key":"<64 hex>"}`; `createVault({ …, key?: Uint8Array | string })`; `hello` result gains `encrypted: boolean` (optional in the type).

- [ ] **Step 1: Write failing tests:**
  - `an encrypted vault opens through the client, and hello says so`.
  - `it reopens by itself after the service is killed`.
  - `a bad key line ends the service without repeating it`: empty, 63 characters, non-hex, not JSON, closed stdin, and nothing sent for 10 s.
  - `a request sent right after the key line is not lost`: both lines in one write.
  - `the client refuses a key of the wrong size` before starting anything.
  - `the key is in no log line, error or command line`, including the failing cases.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Read the key line from the same stream reader that serves requests.
- [ ] **Step 4:** Run → PASS; `npm run schema && npm run docs && npm run build:client`. Commit `feat: pass a vault key over stdin`.

### Task 5: Encrypting an existing vault

**Files:**
- Create: `packages/service/src/vault/encrypt.ts`, `packages/client-ts/src/encryptVault.ts`
- Modify: `main.ts`, `packages/client-ts/src/index.ts`
- Test: `packages/service/test/encrypt.test.ts`, `packages/client-ts/test/encryption.test.ts`

**Interfaces:**
- Produces: service mode `--encrypt --key-stdin [--remove-plain-backups]`, one JSON line then exit; `encryptVault({ command, args?, vaultPath, appId, key, removePlainBackups? }): Promise<{ encrypted: true; plainBackups: string[]; removed: string[] }>`.

- [ ] **Step 1: Write failing tests:**
  - `an existing vault is encrypted with everything in it`: memories, links, revisions, events, embeddings, settings, experiences, lesson state and associations equal before and after; search works; no plain write log is left.
  - `a failure at any step leaves the original`: fail after the copy, after encrypting, during the check, and at the swap; the original opens unchanged, and a second run succeeds.
  - `an open vault is refused` (`VAULT_IN_USE`), `another app's vault is refused`, `an already encrypted vault is refused` without change.
  - `plain backups are listed, and removed only when asked`: backups, before-restore copies and `.bak-*` files; never a file that is not this vault's.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement in this order, under the vault's lock:

```
checkpoint(TRUNCATE) → VACUUM INTO <vault>.encrypting → on the copy: journal_mode=DELETE, cipher, rekey
→ reopen the copy with the key: integrity_check, and per-table count and SHA-256 of rows in key order equal the original's
→ close both → rename the copy over the original → delete a leftover plain -wal/-shm
```
  A leftover `<vault>.encrypting` from an earlier attempt is replaced.
- [ ] **Step 4:** Run → PASS. Commit `feat: encrypt an existing vault`.

### Task 6: Window, guide and final check

**Files:**
- Modify: `packages/ui/src/views/settings.ts` and its test, `docs/integration.md`, `README.md`

- [ ] **Step 1:** Failing test: `settings say whether the vault is encrypted`, exact copy `This vault is encrypted. Without its key it cannot be opened.` and `This vault is not encrypted.`; an older service that does not say shows neither. Implement → PASS.
- [ ] **Step 2:** Guide section "Private vaults": supplying a key; a random key locked with the user's password; a lost key means a lost vault; encrypting an existing vault and asking about old backups; deleting a plain file does not guarantee its data is gone from the disk; exports are readable text; the two files an app must bundle.
- [ ] **Step 3:** `npm run schema && npm run docs`, all builds, the full suite with and without a key, typecheck → PASS.
- [ ] **Step 4:** Commit `docs: private vaults`. Update the graph: `GRAPHIFY_OUT=<scratch>\hypersynapse-graph\graphify-out GRAPHIFY_BACKEND=none graphify update <repository>`.
