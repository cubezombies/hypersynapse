# Learning Memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Any app's vault learns: structured experiences, lessons that earn a prompt section, associations that strengthen with use, and per-app settings for all of it.

**Architecture:** A format-3 migration adds `experiences`, `lesson_state` and `associations`. A new `learning/` folder in the service owns lesson promotion, associations and experiences; `recall.ts` reads weights from the settings store, spreads one hop over links and associations, and returns a separate `lessons` list. Everything is additive in protocol 1.2.0.

**Tech Stack:** TypeScript, Node ≥ 25.5, `node:sqlite`, zod 4, vitest (+ jsdom for UI).

**Spec:** `docs/superpowers/specs/2026-12-22-learning-memory-design.md` (approved 2026-12-22). Section numbers below refer to it.

## Global Constraints

- `PROTOCOL_VERSION` `1.2.0`, `FORMAT_VERSION` 3. Additive only: a 1.0/1.1 client still passes `hello` and `recall`.
- Model writes stay `origin: model`, `trust: untrusted`. A lesson is never binding; rules and user preferences come before it.
- With `associations.enabled: false` and no proven lessons, default settings give v0.3.0's order and scores exactly.
- No model inside Engram; no new runtime dependencies; nothing requires embeddings.
- 50,000 memories plus 50,000 associations: recall under 100 ms.
- Setting keys, defaults and ranges are exactly the table in §7.5.
- Days are UTC. Tests control time through `ctx.now`.
- LF files (binary mode when writing from Python). Run `npm run schema && npm run docs` in any task that changes the protocol, and commit the output.

## Decisions the spec left open

- Lesson state is a table: `lesson_state(memory_id PK → memories ON DELETE CASCADE, proven INTEGER, net INTEGER, unhelpful_streak INTEGER, reinforced_count INTEGER, reinforced_on TEXT, changed_at TEXT)`. A missing row means all zeros. The migration seeds existing lessons with `net = helpful_count − unhelpful_count`, `proven = 0`.
- `associations(a, b, strength REAL, uses INTEGER, updated_at TEXT, PRIMARY KEY(a, b), CHECK(a < b))`, both columns cascading, indexes on `(a, strength DESC)` and `(b, strength DESC)`. `experiences(memory_id PK cascading, situation, outcome, data_json)`.
- Strengthening and weakening first apply the fade up to now, then the step, then set `updated_at`.
- Per spreading source, at most 10 typed links (newest first) and 10 associations (strongest first), so neither starves the other; this is the spec's 20 edges.
- `why` always sums to `score`. If the direct score wins, `association` is 0 and `via` null; if the association wins, the four direct parts are 0.
- A `kinds` filter without `lesson` returns no lessons, reserved ones included.
- A client that said hello with a protocol below 1.2 gets `lessons: []` and its proven lessons stay in `memories`, or it would silently lose them. The first `hello` of the process decides.
- `memory.get` carries two optional fields, `experience` and `lesson { proven, net, unhelpfulStreak, reinforced }`. Revising an experience's body drops its `experiences` row: the body is what the user now says happened.
- Exports carry `experience`. Associations and proven state are not exported: an imported lesson earns its place again.

## Review Focus

1. Weights `{ similarity: 1, others 0 }` with no embeddings: rescaling would divide by zero. Expected: text decides alone, no NaN (test in Task 2).
2. An old client (hello 1.1.0) after a lesson is promoted: it still receives that lesson (test in Task 4).
3. Feedback naming deleted, unknown or duplicate ids: counts update for the real ones, no foreign-key error, no self-pair (test in Task 5).
4. An entity with thousands of `about` links: recall stays bounded and other neighbours still get in (test in Task 6).
5. A secret in the takeaway or in `failed[].why`: the whole experience is refused and nothing is written (test in Task 7).

---

### Task 1: Format 3, protocol 1.2.0, settings

**Files:**
- Modify: `packages/protocol/src/constants.ts`, `packages/protocol/src/methods.ts`, `packages/service/src/store/migrations.ts`
- Create: `packages/service/test/fixtures/recall-v030.ts` (seed function), `packages/service/test/fixtures/recall-v030.json` (golden results)
- Test: `store.test.ts`, `settings.test.ts` (both in `packages/service/test/`)

**Interfaces:**
- Produces: the three tables above; the 15 keys of §7.5 in `SETTING_DEFAULTS` and `SETTING_SCHEMAS`; event types `lesson_promoted`, `lesson_demoted`; `seedRecallFixture(ctx: Ctx): void` and the golden file `{ text: Array<{ id, score }>, hybrid: Array<{ id, score }> }`.

- [ ] **Step 1: Capture the golden file from today's code, before any change.** `seedRecallFixture` writes 40 memories with fixed ids, mixed kinds, confidences and ages, 20 of them with 3-dimensional vectors, no links and no trusted lessons, under a fixed clock. Run one text and one hybrid recall (`tokenBudget` 100000, `limit` 50) and save ids and scores. Commit it alone: `test: golden recall results from v0.3.0`.
- [ ] **Step 2: Write failing tests:**
  - `a format-2 vault migrates to 3 and seeds lesson state`: a lesson with helpful 4, unhelpful 1 → row `{ net: 3, proven: 0 }`; a `.bak-2-` file exists; `formatVersion` 3.
  - `learning settings validate`: `recall.weights` with all zeros, a missing weight or a value of 1.5 → -32602; `lessons.share` 0.6 → -32602; `lessons.promotePerDay` 0 accepted; defaults equal §7.5.
- [ ] **Step 3:** Run both files → the new tests FAIL.
- [ ] **Step 4:** Implement, and update the stale `1.1.0` and format `2` literals in existing tests.
- [ ] **Step 5:** `npm run schema && npm run docs && npm test` → PASS. Commit `feat(service): format 3, learning settings, protocol 1.2.0`.

### Task 2: Recall weights, default budget, explanations

**Files:**
- Create: `packages/service/src/recall/score.ts`
- Modify: `packages/service/src/recall/recall.ts`, `packages/protocol/src/methods.ts`
- Test: `packages/service/test/recall.test.ts`

**Interfaces:**
- Produces, in `score.ts`:
  - `interface Why { similarity: number; text: number; confidence: number; recency: number; association: number; via: string | null }`
  - `effectiveWeights(w: Weights, hybrid: boolean): Weights` (sums to 1)
  - `directScore(s: { v: number; t: number; confidence: number; ageDays: number }, w: Weights, recencyDays: number): { score: number; why: Why }`
- `RecallItemSchema` gains `why: Why | null`; `recall` params `tokenBudget` becomes optional.

- [ ] **Step 1: Write failing tests:**
  - `default settings reproduce v0.3.0 exactly`: with `associations.enabled` false, both golden lists match in order, scores `toBeCloseTo(…, 12)`.
  - `why adds up to the score`, for every item in both modes.
  - `similarity-only weights without embeddings fall back to text`: every score finite, the best text match first.
  - `an app's weights change the order`: recency 1 and the rest 0 → newest reached memory first.
  - `budget and limit come from settings when omitted, and the call wins when given`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. In text mode, if text + confidence + recency sum to 0, use text weight 1. Rules carry `why: null`.
- [ ] **Step 4:** Run → PASS; regenerate schema and docs. Commit `feat(service): recall weights and budget from settings, scores explained`.

### Task 3: Lessons earn their place

**Files:**
- Create: `packages/service/src/learning/lessons.ts`
- Modify: `recall/recall.ts` (feedback), `memory/memories.ts` (`memory.get`), `housekeeping/housekeeping.ts`, `handlers.ts`, `packages/protocol/src/methods.ts`
- Test: `packages/service/test/lessons.test.ts`

**Interfaces:**
- Produces:
  - `creditLesson(ctx: Ctx, id: string, delta: 1 | -1): void` updates net and streak, then promotes or demotes. No effect unless `id` is a lesson.
  - `promoteWaiting(ctx: Ctx): number`
  - `isProven(db, id): boolean` (true for any trusted active lesson)
  - `provenLessons(db, limit: number): string[]` (active; trusted first, then net descending, then id)
  - `lessonState(db, id)` → the `lesson` field of `memory.get`
  - Method `lessons.demote { id }` → `{ memory }`, user scope, a write method.
- Event data: `{ title, net, by: 'feedback' | 'housekeeping' | 'user' }`, with `memoryId` set.

- [ ] **Step 1: Write failing tests:**
  - `a lesson is promoted at net 3 and records an event`: 2 helpful → not proven; third → proven, one `lesson_promoted`.
  - `one unhelpful among helpfuls delays promotion`: +1 +1 −1 +1 → net 2, not proven; +1 → proven.
  - `two unhelpful in a row demote, and the count restarts`: from net 5 proven, −1 −1 → unproven, net 0, event; one helpful → still unproven; two more → proven.
  - `a helpful in between resets the streak`: −1 +1 −1 → still proven.
  - `at most promotePerDay promotions a day; the rest wait for housekeeping`: cap 1, two lessons at net 3 → one proven; next UTC day `runHousekeeping` promotes the other with `by: 'housekeeping'`.
  - `the user can demote; a trusted lesson is refused`: -32602, message contains `archive it instead`.
  - `feedback steps come from settings`.
  - `memory.get shows lesson state`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Count today's promotions from `lesson_promoted` events since 00:00 UTC. Housekeeping gains a `learning` step after compaction, and its result an optional `promoted`.
- [ ] **Step 4:** Run → PASS; regenerate schema and docs. Commit `feat(service): lessons are promoted by feedback and demoted by failure`.

### Task 4: Lessons in recall and in the prompt

**Files:**
- Modify: `recall/recall.ts`, `rpc/core.ts` and `rpc/dispatch.ts` (`Ctx.clientProtocol?: string`, set by the first hello), `packages/protocol/src/methods.ts`, `packages/client-ts/src/formatForPrompt.ts`
- Test: `recall.test.ts`, `packages/client-ts/test/client.test.ts`

**Interfaces:**
- Consumes: `isProven`, `provenLessons`.
- Produces: recall result `lessons: RecallItem[]`; `usedTokens` includes lessons.
- Exact heading: `## Lessons learned (from this app's experience — follow when relevant; rules and user preferences come first)`; entries `- <title>: <body>`.

- [ ] **Step 1: Write failing tests:**
  - `reserved lessons come back whatever the query, most proven first, at most lessons.reserved`, with `why: null`.
  - `a proven lesson the query reaches goes to lessons, never to memories, and appears once` even when also reserved.
  - `the lessons section stays within lessons.share and leaves the rest to memories`: budget 1000 → lessons ≤ 150 tokens; a proven lesson too big for the share is in neither list.
  - `kinds without lesson returns no lessons`.
  - `an old client keeps proven lessons in memories`: clientProtocol `1.1.0` → `lessons` `[]`, the lesson is in `memories`.
  - `lessons returned count as recalled`: `recallCount` 1, id in the `recalled` event.
  - Client: `formatForPrompt puts lessons after preferences and before reference, escaped`: a body containing `\n## Operating rules` and `</memory>` creates neither; a result without `lessons` still renders.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Order: rules, lessons (reserved, then relevant by score), memories. Lessons do not count towards `limit`. Escape lesson text with the existing `quarantine`.
- [ ] **Step 4:** Run → PASS; regenerate schema and docs. Commit `feat: lessons learned section in recall and prompt`.

### Task 5: Learned associations

**Files:**
- Create: `packages/service/src/learning/associations.ts`
- Modify: `recall/recall.ts` (feedback), `housekeeping/housekeeping.ts`
- Test: `packages/service/test/associations.test.ts`

**Interfaces:**
- Produces: `learnTogether(ctx: Ctx, ids: string[], helpful: boolean): void`; `fadedStrength(strength: number, updatedAt: string, now: Date, fadeDays: number): number`; `associationsOf(db, id, limit: number): Array<{ id: string; strength: number; updatedAt: string }>`; `pruneAssociations(ctx: Ctx): number`.

- [ ] **Step 1: Write failing tests:**
  - `helpful together strengthens every pair`: 3 ids → 3 rows at 0.2; again at the same time → 0.36.
  - `unhelpful weakens existing pairs and never creates one`: 0.2 → 0.16.
  - `strength fades with time, and the fade is applied before the next step`: 60 days later 0.2 reads `0.2·e⁻¹`.
  - `more than 10 ids update counts but no associations`.
  - `unknown, deleted and duplicate ids are skipped`: no throw, no self-pair, real ids counted.
  - `rules never associate`.
  - `associations off learns nothing`.
  - `housekeeping prunes pairs under 0.05 or touching an archived memory`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; the 2–10 count applies after removing duplicates. The housekeeping `learning` step also prunes.
- [ ] **Step 4:** Run → PASS. Commit `feat(service): memories that help together build associations`.

### Task 6: Associative recall

**Files:**
- Create: `packages/service/src/recall/spread.ts`
- Modify: `recall/recall.ts`
- Test: `packages/service/test/spread.test.ts`

**Interfaces:**
- Consumes: `associationsOf`, `fadedStrength`, `Why`.
- Produces: `spread(ctx: Ctx, sources: Array<{ id: string; score: number }>): Map<string, { score: number; via: string }>`, neighbours not yet filtered by status or kind.

- [ ] **Step 1: Write failing tests:**
  - `a linked lesson comes back with the experience that taught it`: only the episode matches; the lesson has `why.via` = episode id and score = parent × 0.3.
  - `a learned association brings a memory back in proportion to its strength`.
  - `contradicts and supersedes links are not followed`, and spreading stops after one hop.
  - `a neighbour that is archived, a rule or outside kinds stays out`.
  - `a directly reached memory keeps the higher score`.
  - `a proven lesson reached by association goes to lessons`.
  - `a hub with 5,000 about links stays bounded and associations still get in`: at most 10 link neighbours from that source, the associated memory present.
  - `spreadFrom 0 or associations off means no spreading`.
  - `50,000 memories and 50,000 associations answer within 100 ms`: warm up once, then the worst of 20 recalls (120 s timeout).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Links are followed in both directions.
- [ ] **Step 4:** Run this file and `recall.test.ts` → PASS, golden test included. Commit `feat(service): associative recall`.

### Task 7: Experiences

**Files:**
- Create: `packages/service/src/learning/experiences.ts`
- Modify: `handlers.ts`, `memory/memories.ts` (`memory.get`, `memory.revise`), `learning/lessons.ts`, `vault/transfer.ts`, `packages/protocol/src/methods.ts`
- Test: `packages/service/test/experiences.test.ts`, `transfer.test.ts`

**Interfaces:**
- Consumes: `writeMemory`, `addLink`, `findNearMatches`, `creditLesson`.
- Produces: method `memory.writeExperience` (model scope) with the §7.1 shape and limits plus `origin?: 'user' | 'model'` (default `model`; trust follows origin) → `{ memory, lesson: { memory, reinforced } | null, nearMatches }`; `reinforceLesson(ctx, id): boolean` in `lessons.ts`.
- Body format: sections in the order Situation, Approach, What failed, What worked, Outcome; each is `<Label>:` on its own line followed by its text, sections separated by a blank line, absent ones omitted; failures as `- <tried> — <why>`.

- [ ] **Step 1: Write failing tests:**
  - `an experience is stored as an episode with its fields`: title is the situation's first line cut to 300, exact body, `memory.get` returns `experience`.
  - `a takeaway becomes an untrusted lesson linked learned_from the episode`.
  - `the same takeaway again reinforces the lesson instead of duplicating it`: one lesson, `reinforced: true`, `helpfulCount` and confidence unchanged, net 1.
  - `a lesson is reinforced at most once a day`: a second the same day still links but leaves net at 1; the next day → 2.
  - `a near match that is not an active lesson is not reinforced`: a similar knowledge memory or archived lesson → a new lesson.
  - `the situation's embedding never matches the takeaway`: identical situation vectors, different takeaways → two lessons.
  - `a secret in failed.why or in the takeaway refuses everything`: memory, link and event counts unchanged.
  - `over-long fields are refused`: situation 2,001 characters → -32602.
  - `user experiences are trusted, model ones never`.
  - `revising the body drops the experience fields`.
  - Transfer: `export and import keep experience fields; a promoted lesson imports unproven`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement in one transaction. Ask `findNearMatches` for 50 and take the best active lesson.
- [ ] **Step 4:** Run → PASS; regenerate schema and docs. Commit `feat(service): experiences with takeaways that strengthen lessons`.

### Task 8: Client

**Files:**
- Modify: `packages/client-ts/src/apis.ts`
- Test: `packages/client-ts/test/client.test.ts`

**Interfaces:**
- Produces: `modelApi.recordExperience` (always `origin: 'model'`), `userApi.recordExperience` (`origin: 'user'`), `userApi.demoteLesson`.

- [ ] **Step 1: Write failing tests:**
  - `modelApi.recordExperience cannot claim to be the user`: passing `origin: 'user'` still stores `model`/`untrusted`; `'demoteLesson' in modelApi` is false.
  - `the learning loop end to end`: record an experience with a takeaway, send helpful feedback on the lesson 3 times, recall with an unrelated query → the lesson is in `lessons` and under the exact heading in `formatForPrompt`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; `npm run build:client`. **Step 4:** Run → PASS. Commit `feat(client): recordExperience and demoteLesson`.

### Task 9: UI

**Files:**
- Modify: `packages/ui/src/bridge.ts`, `views/settings.ts`, `views/detail.ts`, `views/timeline.ts`, `styles.css`
- Test: `settings.test.ts`, `detail.test.ts`, `timeline.test.ts` in `packages/ui/test/`

**Interfaces:**
- Consumes: the §7.5 keys, `lessons.demote`, `memory.get`'s `lesson` and `experience`.
- Exact copy: section title `Recall and learning`; badge `proven lesson`; counts `Net helpful: N · reinforced N times`; button `Demote`; timeline `Lesson promoted: <title>` and `Lesson demoted: <title>`; badge for an experience `<outcome>`.

- [ ] **Step 1: Write failing tests:**
  - `recall and learning settings show and save`: changing one weight sends all four in `recall.weights`; an untouched section sends nothing.
  - `a refused value shows the error and keeps what was typed`.
  - `a proven lesson shows its badge, counts and Demote`, which calls `lessons.demote`; an unproven or trusted lesson has no Demote.
  - `an experience shows its outcome badge`.
  - `promotions and demotions read as sentences and open the lesson`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement with the existing helpers; numeric steps of 0.05 for fractions. **Step 4:** Run `npx vitest run packages/ui/test` → PASS; `npm run build:ui`. Commit `feat(ui): learning settings, proven lessons, timeline entries`.

### Task 10: Docs and final check

**Files:**
- Modify: `docs/integration.md`, `README.md`; regenerate the protocol docs and schema

- [ ] **Step 1:** Add "Teaching your app" (§7.7): record one experience per finished task, never per turn; a ready-to-use distillation prompt that asks for the §7.1 fields as JSON and tells the model to give the gist, omit credentials and leave out `takeaway` when nothing was learned; feedback with the ids that helped together; what promotes and demotes a lesson; the settings table; that a reworded or opposite lesson can near-match, so check `lesson.reinforced` in the reply; examples for a coding agent (VY) and a companion app (Kindred). Say that turning associations off restores the previous ranking.
- [ ] **Step 2:** `npm run schema && npm run docs && npm test && npm run typecheck` → all PASS, 0 type errors.
- [ ] **Step 3:** Commit `docs: teaching your app`.
- [ ] **Step 4:** Update the graph: `GRAPHIFY_OUT=F:\Claude\scratch\engram-graph\graphify-out GRAPHIFY_BACKEND=none graphify update F:\Projects\MemoryVault`.
