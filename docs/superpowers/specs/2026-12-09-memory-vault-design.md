# Memory Vault — Design

Status: draft for owner approval · 2026-12-09 · working name "Memory Vault" (final name: owner's call)
First consumer: VYRAXIS (Electron/Node). Second planned: Kindred (Tauri + Python core). Others later.

Marked **[owner]** = decided by the owner in conversation. Marked **[call]** = designer's call, open to
correction. Everything else is left to the builder (§12).

---

## 1. Intent

Any app that runs an LLM can embed a vault and get a complete, browsable record of what its model knows:
what it learned and from where, the rules it must follow, what happened, what went wrong and what fixed it,
and how all of that grew over time. The model uses the vault for **recall, self-improvement and
self-learning**; the user can **browse** it as a clickable graph of memories. [owner]

Concrete examples [owner]:
- "VY, go learn Rust" → VY researches, stores what it learned with sources, and draws on it later.
- "Never push to main" → stored as a hard rule VY keeps and obeys from then on.

## 2. Goals

1. **One codebase, many vaults.** Every app runs the same vault code from one separate repo, developed and
   released on its own cycle; each app's vault is its own and never shared. [owner]
2. **Full record.** Memories are revised and superseded, not overwritten; history is kept. [owner]
3. **Model-facing.** The host app's model reads from and writes to the vault for recall, learning and
   self-improvement. [owner]
4. **User-facing browser.** A "neural net" graph view: memories are nodes, relationships are edges, clicking
   a node opens the memory. Plus a timeline view of growth. [owner]
5. **Language-neutral.** Any app, in any language, can integrate (Node and Python first). [owner]
6. **Local and private.** No network, no telemetry; data lives in the host app's data folder. [owner + call]

## 3. Non-goals (for now)

- Sharing or syncing memories between vaults or machines. (Export/import of a whole vault is in scope.)
- Running a model inside the vault (embeddings and any judgment come from the host app). [call]
- Multi-user or cloud hosting.
- Integration into apps beyond VYRAXIS before the vault is complete. [owner: "plan the vault before adding
  it to a bunch"]

## 4. Anti-goals (failure even if it "works")

- **Learned content becomes instructions.** Text read from the web or files must never act as a rule or a
  prompt instruction. A poisoned page must not be able to change the model's behaviour.
- **The model rewrites its own rules unsupervised.** Model-proposed rules stay non-binding until the user
  approves them.
- **Rules missed because search didn't surface them.** Active rules are always delivered, never left to
  relevance ranking.
- **Decorative UI.** Every node, edge and animation shows real data and is clickable (owner's standing rule
  from Arachne).
- **A new open port.** No network listener, ever (lesson from VYRAXIS finding C1, the open API on :3000).
- **Silent data loss.** No destructive migration without a backup; deletes are explicit user actions.

## 5. Constraints

- Owner's environment: everything installs to `F:`; nothing to `C:`.
- Hosts may hold only one model at a time (VYRAXIS and Kindred both enforce single residency), so the vault
  must not load a model.
- Small context windows: VYRAXIS's built-in CPU engine defaults to 2,048 tokens. Recall must work within a
  token budget the host passes per request.
- The vault repo is standalone. It contains no host-app code, and host apps contain only a thin client.
- Lodestar stays out of this (its standing rule: never share code with other projects).

## 6. Approaches considered

| | Approach | Gains | Costs |
|---|---|---|---|
| **A** ✔ | **Local vault service**: a standalone program each app starts as a child process and talks to over stdio, with thin generated clients per language | Truly one codebase; any language; independent releases; process isolation | Host must manage a child process; IPC instead of in-process calls |
| B | Rust core + native bindings (napi for Node, PyO3 for Python) | Fastest; in-process | Hardest to build; another native module per platform (already VY's pain point with sqlite3/node-llama-cpp across Electron upgrades) |
| C | Shared SQLite format, separate Node and Python libraries | Simplest start; no extra process | Two codebases drift apart; breaks "same vault code" |

**Chosen: A** [owner]. Implementation language: TypeScript, shipped as a single standalone executable so
hosts need no Node install [call].

## 7. Architecture

```
 Host app (VY, Kindred, …)                         Memory Vault repo
 ┌──────────────────────────────┐                 ┌───────────────────────────────┐
 │ model + embedding provider   │                 │ vault service (executable)    │
 │ thin client (TS / Python)  ──┼── stdio JSON ──►│  protocol layer (versioned)   │
 │                              │     RPC         │  memory engine: write, recall,│
 │ webview panel ◄─ vault UI    │                 │   rules, links, revisions     │
 │   bundle; calls relayed by   │                 │  safety: secret scan, trust   │
 │   host bridge → client       │                 │  storage: one SQLite file     │
 └──────────────────────────────┘                 └───────────────────────────────┘
          vault file lives in the host's data folder, e.g. F:\VYRAXIS\data\vault\vault.db
```

### 7.1 Components

1. **Vault service.** Long-lived child process, one per host app instance, one vault file per instance.
   Started with `--vault <path> --app <appId>`. Speaks JSON-RPC 2.0 over stdin/stdout; logs to stderr.
   No sockets, no ports. [call]
2. **Protocol definition.** One machine-readable schema (methods, params, results, errors) in the repo.
   The TS and Python clients and the protocol docs are generated or checked against it.
3. **Clients.** `@memory-vault/client` (TS) and `memory_vault` (Python). Each spawns the service, does the
   handshake, exposes typed methods, restarts the service on crash, and shuts it down with the host.
4. **Vault UI bundle.** Static web app (graph, timeline, memory detail, rules, approvals) shipped as files
   in the vault release. The host loads it in its own webview and injects one bridge function,
   `vaultCall(method, params)`, which the host relays to its client. No server for the UI. [call]
5. **Storage.** One SQLite file per vault (WAL mode), with full-text search. Format is versioned and
   documented so a future non-TS reader is possible.

### 7.2 Handshake and lifecycle

- `hello` → returns service version, protocol version, vault format version, appId. The client refuses a
  major protocol mismatch with a clear error.
- On open, if the vault format is older: copy the file to `vault.db.bak-<formatVersion>-<timestamp>`, then
  migrate in a transaction. If the format is newer than the service supports: open read-only and report it.
- The vault file is locked to one service instance; a second opener gets a clear "in use" error.
- `shutdown` flushes and exits; the client also kills the process if the host exits.

## 8. Data model

### 8.1 Memory kinds [owner agreed to all]

| Kind | What it holds | How it's used |
|---|---|---|
| `rule` | A hard operating rule ("never push to main") | **Always** delivered while active |
| `preference` | How the user likes things done | Recalled by relevance; followed by default, not enforced |
| `knowledge` | Facts and things learned | Recalled by relevance |
| `skill` | A step-by-step procedure that worked | Recalled when the task matches |
| `episode` | What happened ("fixed login bug; cause X") | History; recalled for similar tasks |
| `lesson` | Mistake → correction pair | Recalled before similar actions; main self-improvement input |
| `goal` | Long-running aim with progress ("learn Rust: ownership next") | Shown in UI; drives learning sessions |
| `entity` | A project, library, repo, person, topic | Hub node that other memories link to |
| `source` | A page, file or conversation something was learned from | Provenance; clickable in the UI |

### 8.2 Memory record (core fields)

- `id` (ULID), `kind`, `title`, `body` (markdown text, rendered as text only in the UI), `tags`
- `status`: `active` | `proposed` (rules awaiting approval) | `superseded` | `archived`
- `priority` (rules only; orders always-on delivery) [call]
- `origin`: `user` | `model` | `import`; `trust`: `trusted` (from user or approved) | `untrusted` (learned
  from external content)
- `confidence` (0–1), `createdAt`, `updatedAt`, `appId`
- Usage stats: `recallCount`, `lastRecalledAt`, `helpfulCount`, `unhelpfulCount`

### 8.3 Other tables

- **revisions**: every change to a memory (who, when, what changed, why). Never deleted except on
  explicit user deletion of the memory.
- **links**: typed edges, `from`, `to`, `type`. Types: `about` (→ entity), `learned_from` (→ source),
  `supersedes`, `contradicts`, `derived_from` (lesson → episode), `part_of` (→ goal), `related`.
- **embeddings**: `memoryId`, `modelId`, `dimensions`, `vector`. Several models can coexist; recall uses
  the one matching the host's current `modelId`.
- **events**: append-only log (written, revised, recalled, rule approved/rejected, imported, deleted); feeds
  the timeline view and the growth metrics.
- **meta**: format version, appId, created date.

## 9. Behaviour

### 9.1 Writing

`memory.write({kind, title, body, origin, trust, links, embedding?})`

1. **Secret scan.** Refuse content matching key, token or password patterns (the error names the pattern
   type, never the value).
2. **Trust.** Content the model learned from external sources is stored `untrusted` and can never be
   `kind: rule`. *Amended 2026-12-22 (review item 2, owner decision):* everything with `origin: model` is
   stored `untrusted`, because the model cannot vouch for itself. A model rule may be untrusted, but only as
   `proposed`; approval makes it `trusted`. A rule that binds at once (a user rule) must be trusted, and only
   trusted rules are ever active, including after an import.
3. **Rules.** `origin: user` → `active`. `origin: model` → `proposed`; becomes binding only through
   `rules.approve` (a user action in the host or the vault UI).
4. **Duplicates and contradictions.** The vault returns near matches (by embedding similarity and full-text
   search) in the write result. The host's model may decide "same / supersedes / contradicts" and call
   `links.add`. The vault itself never judges meaning (no model). [call]
5. Record an event; return the id and the near matches.

### 9.2 Recall (before a model request)

`recall({query, queryEmbedding?, modelId, tokenBudget, kinds?, limit?})` returns:

- `rules`: every `active` rule, always, ordered by priority, followed by a `rulesTokenEstimate`. If the
  rules alone exceed the budget, the result says so instead of silently truncating.
- `memories`: ranked by a hybrid score (vector similarity + full-text + confidence + recency), filled up to
  the remaining budget. `superseded`, `archived` and `proposed` memories are excluded.
- Every item is tagged with its trust level. **Hosts must put untrusted memories into the prompt as quoted
  reference material, never as instructions**, and the clients provide a `formatForPrompt()` helper that
  does exactly that.

The host reports outcomes with `recall.feedback({memoryIds, helpful})`, which updates confidence and usage.

### 9.3 Self-learning ("go learn X")

Host-driven. The vault provides the structure:
1. `goal` memory created ("Learn Rust").
2. As the host's model researches: `source` memories for pages read, `knowledge` and `skill` memories linked
   `learned_from` the source and `part_of` the goal, all `untrusted` unless the user confirms them.
3. The goal's progress note is revised as learning proceeds; the timeline shows the growth.

### 9.4 Self-improvement

- After a task, the host writes an `episode`. On failure followed by a fix, it writes a `lesson`
  (`derived_from` the episode).
- The host's model may propose a rule from repeated lessons; it lands as `proposed` with links to the
  lessons that motivated it, so the user can see why before approving.

### 9.5 Forgetting and correction

- Nothing is silently deleted. Low-confidence or unused memories drop out of recall (score) but stay
  browsable.
- User actions: edit (new revision), archive, delete (hard delete of the memory and its revisions, recorded
  as a tombstone event without content), export, import.

### 9.6 Embedding model changes

`embeddings.missing({modelId, limit})` lists memories lacking vectors for the current model; the host
computes them in batches and calls `embeddings.put`. Until they're complete, recall falls back to full-text
search plus whatever vectors exist, and says so in the result.

## 10. Vault UI

- **Graph view (main).** Nodes = memories, coloured by kind, sized by confidence or use; edges = links,
  styled by type. Entities act as cluster hubs. Filter by kind, status, trust, tag, date. Search box. Click
  a node → detail panel. Large vaults: show clusters first and expand on demand, so the view stays readable
  at thousands of nodes.
- **Timeline view.** Events over time: memories added, revised, superseded; goals progressing.
- **Detail panel.** Body (rendered as text, no HTML injection), metadata, trust, revisions (diff), links
  (clickable), usage stats, and actions (edit, archive, delete).
- **Rules panel.** Active rules, plus a queue of proposed rules with approve/reject and the linked lessons
  that motivated each.
- Every visual element is backed by real data and is clickable [owner standing rule].
- Strict CSP; the only channel out of the UI is the injected `vaultCall` bridge.

## 11. Security summary

- No network access: stdio only, no listener, no outbound calls.
- Untrusted content is quarantined from instructions at three layers: storage (`trust` field, can't be a
  rule), recall (tagged), and the client prompt helper (quoted as reference).
- Rules: only user-given or user-approved rules are binding.
- **Model vs user scope** [call]. The service can't tell who is calling over one pipe, so the clients
  expose two surfaces: `modelApi` (recall, write, feedback, propose; never approve, delete or edit rules)
  for the host to wire into its model's tools, and `userApi` (everything) for the host UI and the vault UI
  bridge. The host must never give the model `userApi`; otherwise the model could approve its own rules.
- Secrets are refused at write.
- Vault file permissions are inherited from the host's data folder; the vault never writes outside its
  directory except the backup file next to it.
- The UI renders memory content as text; CSP; no remote resources.

## 12. Left to the builder

- Executable packaging (Node SEA, `bun build --compile`, or similar). Requirements: one binary per OS, no
  Node install needed, runs from `F:`.
- SQLite driver. Preference [call]: built-in `node:sqlite` to avoid native modules, if it's stable on the
  chosen runtime; otherwise a bundled driver.
- Vector search: brute-force cosine in memory is fine at expected scale (≤ tens of thousands); `sqlite-vec`
  can come later behind the same interface.
- Graph rendering library for the UI (must handle clustering and thousands of nodes).
- Hybrid ranking weights; secret-scan pattern set; token-estimate method (the host may pass its own
  tokenizer count).
- Repo layout, test framework, CI.

## 13. Milestones

1. **Core.** Service, protocol schema, storage and migrations, write/read/revise/link, secret scan, TS
   client, handshake. Tests: protocol contract, migrations with backup, file locking, secret refusal.
2. **Recall and rules.** Hybrid recall with token budget, always-on rules, proposed→approved flow, trust
   tagging, `formatForPrompt`, feedback. Tests: rules never dropped, untrusted never formatted as
   instructions, budget respected.
3. **UI.** Graph, timeline, detail, rules/approvals, bridge contract. Tests: rendering with a seeded vault of
   thousands of memories; no HTML injection from memory bodies.
4. **VYRAXIS integration** (in the VY repo, under VY's change-control rules): spawn the service with
   `F:\VYRAXIS\data\vault\`, inject rules + recall into model requests, write episodes and lessons,
   "learn X" command, rule approvals, vault panel. Depends on VY's built-in-model routing fix (separate
   VY task).
5. **Python client + Kindred** (later, per owner).

## 14. Open items for the owner

- Final product name.
- Where the vault repo lives and is hosted (proposed: `F:\Projects\MemoryVault`, private GitHub repo like
  Arachne).
- Licence for the vault repo.
