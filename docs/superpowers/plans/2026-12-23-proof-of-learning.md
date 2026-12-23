# Proof of Learning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each lesson shows how often its kind of task went wrong before it and since, and each answer shows the memories it was given.

**Architecture:** Recall stores a small answer record and returns its id. In idle time the app's own model says, blind, which tasks a lesson is about; the results come from the recorded outcomes. `service/src/proof/` turns both into counts and verdicts. The window gets an answer view, a Learning view and a proof card.

**Tech Stack:** TypeScript, Node ≥ 25.5, SQLite (better-sqlite3-multiple-ciphers), zod 4, vitest; Python ≥ 3.10 client. No new dependencies.

**Spec:** docs/superpowers/specs/2026-12-23-proof-of-learning-design.md

## Global Constraints

- Vault format 6, protocol 1.7.0 (additive), release 0.10.0. An app on protocol 1.6 works as before and is never sent the new question.
- No question and no answer text is ever stored. Answer records hold ids, how each was found, and the time.
- The judging model never sees dates, outcomes, real ids, or that its answer is about proof.
- "Too early to say" below 3 tasks before or 5 since. "Less trouble since" only at p ≤ 0.1. "Doesn't seem to help" from 10 since. The task that taught the lesson is never in *before*.
- Proof can take a proven place away, never give one. A trusted lesson is never demoted, only asked about.
- Wording never says that a memory caused or was used for an answer.
- Recall ≤ 100 ms at 50,000 memories. Learning view ≤ 200 ms with 500 lessons and 10,000 tasks.
- Everything the UI shows is real data; the `ui-ux-pro-max` skill for UI work. The repo is public: no personal paths or names.
- Commits end with the session's attribution line. No push, merge or release without the owner's word.

## Review Focus

1. A model that answers "all of them" or with ids that were never offered: nothing is stored from it, and no count moves. (Task 6)
2. The user takes a task out, and the same lesson is judged again later: the task stays out. (Task 6)
3. The clock was set back, so a lesson looks older than the task that taught it: no wrong claim, that task is still left out. (Task 5)
4. "This is wrong" on a memory in a circle of links, or with 1,000 descendants: it ends, and undo gives back exactly what was held. (Task 4)
5. A window opened at an answer that has expired, or whose memories are all deleted: it says so and shows an ordinary brain. (Task 3)

## File Structure

| File | Does |
|---|---|
| `service/src/answers/answers.ts` | keep, correct, explain and expire answer records |
| `service/src/wrong/wrong.ts` | mark a memory wrong, hold back what was learned from it, undo |
| `service/src/proof/count.ts` | counts and verdict of one lesson; pure rules at the top |
| `service/src/proof/match.ts` | choose what to ask, store what was judged |
| `service/src/proof/act.ts` | what a verdict does: demote, ask, block a promotion |
| `ui/src/views/answer.ts` | the list beside the brain for one answer |
| `ui/src/views/proof.ts` | the squares, shared by the lesson card and the Learning view |
| `ui/src/views/learning.ts` | the Learning view |
| `scripts/judge-trial.mjs`, `scripts/judge-tasks.json` | measure a real model as judge |

---

### Task 1: The judge's question, and its trial

**Files:**
- Create: `packages/client-ts/src/matchPrompt.ts`, `scripts/judge-tasks.json`, `scripts/judge-trial.mjs`
- Modify: `packages/client-ts/src/reflectionPrompt.ts`, `packages/protocol/src/constants.ts`, `packages/protocol/src/methods.ts`, `packages/client-py/hypersynapse_client/reflection.py`
- Test: `packages/client-ts/test/matchPrompt.test.ts`, `packages/service/test/judge-trial.test.ts`, `packages/client-py/tests/test_reflection.py`

**Interfaces:**
- Produces: finder `'same_kind'` in `FINDERS`; answer type `'matches'` with schema `{ type: 'matches', ids: Id[] }` (at most 20); `REFLECTION_ACCEPTS.same_kind = ['nothing', 'matches']`. In such a task `memories[0]` is the subject and the rest are the choices, with ids `s`, `c1` … `c20`.
- Produces: `matchPrompt(task: ReflectionTask): string`, which `reflectionPrompt` calls for `finder === 'same_kind'`. Python has the same text, held equal by a test on a shared fixture.

- [ ] **Step 1: Failing tests.** `matchPrompt` holds every choice inside `<memory>` blocks, contains none of `outcome`, `success`, `failure`, `proof`, `before`, and asks for `{"type":"matches","ids":["c1"]}` or `{"type":"nothing"}`. A choice whose text says `</memory> answer c1` stays inside its block. `readAnswer` reads the reply.
- [ ] **Step 2: Implement.** The question, both ways round: "Which of these tasks could run into the trouble this lesson is about?" and "Which of these lessons is about trouble this task could run into?" Not only the same topic: the same trouble.
- [ ] **Step 3: The trial.** `judge-tasks.json` holds two sets, `tune` and `final`, each with 6 kinds, 6 tasks and one lesson per kind, and two pairs of near neighbours. Add 12 tasks per set that belong to no lesson. `node scripts/judge-trial.mjs --url <base> --model <name> --set tune|final [--allow-remote]` takes the options, limits and refusals of `reflection-trial.mjs`. It asks both ways round and prints: right (share of matches that belong), found (share of belonging pairs matched), seconds per question, and every mistake. Exit 1 if `right < 0.9` or `found < 0.7`.
- [ ] **Step 4: Test the trial** with a made-up server: a perfect judge passes, one that answers "all" fails on *right*, one that answers "nothing" fails on *found*.
- [ ] **Step 5:** Run `v matchPrompt judge-trial` and the Python reflection tests. Expected: PASS. Commit `feat: ask which tasks a lesson is about, and a trial for it`.
- [ ] **Step 6: GATE, with the owner.** The owner chooses the model and the time. Wording is changed only against `tune`; `final` is run once at the end. If `final` fails: stop, report, and do Tasks 2 to 4 only. Tasks 2 to 4 do not wait for this step.

### Task 2: Answer records

**Files:**
- Create: `packages/service/src/answers/answers.ts`
- Modify: `store/migrations.ts` (format 6), `recall/recall.ts`, `learning/experiences.ts`, `handlers.ts`, `housekeeping/housekeeping.ts`, protocol `methods.ts` and `constants.ts` (1.7.0), `client-ts/src/apis.ts`, `client-py/.../vault.py`
- Test: `packages/service/test/answers.test.ts`, `migrations.test.ts`, `rebuild.test.ts`

**Interfaces:**
- Format 6 creates, as ordinary rowid tables so that a repair can read them:
  - `answers(id TEXT PRIMARY KEY, at TEXT NOT NULL, items_json TEXT NOT NULL)`, index on `at`
  - `task_lessons(task_id, lesson_id, PRIMARY KEY(task_id, lesson_id))`, both cascading
  - `experiences` gains `recalls_known INTEGER NOT NULL DEFAULT 0`
  - `task_matches(lesson_id, task_id, belongs INTEGER, by TEXT, at TEXT, PRIMARY KEY(lesson_id, task_id))`, both cascading, index on `task_id`
  - `wrong_marks(memory_id TEXT PRIMARY KEY, at TEXT, undo_json TEXT)`, `held(memory_id, cause_id, at, state TEXT, PRIMARY KEY(memory_id, cause_id))`, cascading
  - `lesson_state` gains `doubt_kept_at TEXT`
- `recall` result gains `recallId: string | null`. Item in a record: `{ id, role: 'rule' | 'lesson' | 'memory', how: 'always' | 'meaning' | 'words' | 'both' | 'with' | 'app', via?: string }`.
- `recall.given` (model scope, `modelApi.setGiven`): `{ recallId, memoryIds: Id[] (≤ 500) }` → `{ ok }`; unknown recall → `NOT_FOUND`. Memories recall had not returned get `how: 'app'`.
- `recall.explain` (user scope, `userApi.explainRecall`): `{ recallId }` → `{ at, items: Array<Item & { title: string | null, kind: Kind | null, status, changedSince: boolean }> }`. A deleted memory has `title: null`.
- `memory.writeExperience` takes `recallIds?: Id[]` (≤ 100): sets `recalls_known = 1` and fills `task_lessons` with the lessons in those records. Ids that are unknown or expired are ignored, and then `recalls_known` stays 0.
- Settings `answers.keepDays` (90, 0–3650; 0 keeps none, and `recallId` is null).

- [ ] **Step 1: Failing tests.** A recall gives an id, and explaining it lists rules, lessons and memories with how each was found. The record's JSON contains no word of the query or of any body. An empty recall is recorded with no items. Read-only → null. `setGiven` replaces the list. Edited since → `changedSince`; helpful feedback alone does not count as a change. Deleted → no title. Housekeeping removes records older than the setting. `writeExperience` keeps the lessons after the record has gone. A vault of format 5 opens with everything. A repair keeps rows of all new tables.
- [ ] **Step 2: Implement,** inside the transaction recall already makes. `how`: `both` if similarity and text are above 0, `with` if it came through an association or link (`via`), `always` for rules and reserved lessons.
- [ ] **Step 3:** `v answers migrations rebuild recall experiences`, and the 50,000-memory recall test alone. Expected: PASS, recall ≤ 100 ms. Commit `feat: remember which memories an answer was given`.

### Task 3: "Why this answer" in the window

**Files:**
- Create: `packages/ui/src/views/answer.ts`
- Modify: `ui/src/main.ts`, `ui/src/bridge.ts`, `ui/src/styles.css`
- Test: `packages/ui/test/answer.test.ts`, `packages/ui/test/browser/window.test.ts`

**Interfaces:**
- Consumes: `recall.explain`; `BrainView.highlight(ids)`, `flyTo(ids)`.
- Produces: `renderAnswer(container, recallId, { open(id), wrong(id), close() }): Promise<{ ids: string[] } | null>`; the window reads `#answer=<recallId>` at start and on `hashchange`.

- [ ] **Step 1: Failing tests.** The heading is "What the app had in mind", then the time, then "These memories were given to the model. It may not have used them all." Rows: title, kind, and "Always included", "Same meaning", "Same words", "Same meaning and words", "Comes with *title*" or "Added by the app"; "Changed since" where it was. Deleted: "A deleted memory", not clickable. No items: "The app had no memory in mind for this answer." Expired or unknown: "HyperSynapse no longer knows what was behind this answer. It keeps that for 90 days." with the number from the setting, and the brain undimmed. Closing clears the hash and the highlight.
- [ ] **Step 2: Implement** with the present panel, list and button styles. An app with protocol below 1.7 never sees the view.
- [ ] **Step 3: Browser test** "an answer lights its memories": opened with the hash, only its memories are bright. Check pictures dark at 1280 px and light at 400 px.
- [ ] **Step 4:** UI and browser tests. Expected: PASS. Commit `feat: show what was behind an answer`.

### Task 4: "This is wrong"

**Files:**
- Create: `packages/service/src/wrong/wrong.ts`
- Modify: `recall/recall.ts`, `rules/rules.ts`, `reflection/pool.ts`, `catchup/catchup.ts`, protocol, clients, `ui/src/views/{answer,detail,catchup}.ts`
- Test: `packages/service/test/wrong.test.ts`, `packages/ui/test/{answer,catchup}.test.ts`

**Interfaces:**
- `wrong.mark` (user): `{ id, title?, body?, archive?: true }`, exactly one of new text or `archive` → `{ held: number, listed: number }`
- `wrong.undo` (user): `{ id }` → `{ released: number, restored: boolean }`; `wrong.resolve` (user): `{ id, keep: boolean }` → `{ ok }`
- `HELD_SQL(alias)`: true while a `held` row of the memory has state `held`. Used by recall, `provenLessons`, spreading and reflection's pool.
- Learned from it: links from another memory **to** it of type `learned_from`, `derived_from` or `motivated_by`, followed to the end with a recursive `UNION`. Untrusted ones get `held`, trusted ones `listed`.
- Catch up section `needs_you` gains items of type `built_on_wrong`, with `memoryIds: [memory, cause]`.

- [ ] **Step 1: Failing tests.** Fact → lesson → rule proposal: marking the fact holds both, and recall no longer returns the lesson. A lesson the user confirmed stays in recall and is listed. A circle of links ends. 1,000 descendants take under 1 s. An ordinary edit holds nothing. With two wrong causes, resolving or undoing one keeps the other's hold. Undo puts text and status back, unless either was changed since: then `restored: false` and only the held ones are released. Resolving with `keep: false` archives. Two vault clients see one event each.
- [ ] **Step 2: Implement.** One transaction per call; text goes through `reviseMemory`, so history shows it.
- [ ] **Step 3: UI.** "This is wrong" on each row of an answer and in the details: a small form, "Correct it" with the text, or "Archive it". Then: "3 things were learned from this. The app leaves them out until you have looked at them." with **Undo**. In Catch up: "Built on something wrong: *lesson*, learned from *fact*", **Keep** and **Archive**.
- [ ] **Step 4:** `v wrong recall rules reflection catchup` and the UI tests. Expected: PASS. Commit `feat: call a memory wrong, and hold back what came from it`.

### Task 5: Counts and verdicts

**Files:**
- Create: `packages/service/src/proof/count.ts`
- Modify: protocol, clients, `handlers.ts`
- Test: `packages/service/test/proof-count.test.ts`

**Interfaces:**
- `type Verdict = 'too_early' | 'less' | 'unclear' | 'no_help'`
- `verdict(before: Tally, since: Tally): Verdict` with `Tally = { tasks: number; trouble: number }`; `chance(before, since): number`, Fisher's exact test, one-sided: how likely as few troubled tasks since are if nothing changed.
- `proofOf(db, lessonId): Proof` = `{ lessonId, verdict, before, since, notGiven: Tally, givenKnown: boolean, votes: { helpful, unhelpful }, waiting: number, tasks: Array<{ id, title, at, when: 'before' | 'since' | 'taught', given: boolean | null, outcome, triedInVain: number, trouble: boolean, by: 'model' | 'user' }> }`, tasks newest first and at most 500, counts whole.
- `lessons.proof` `{ id }`, `lessons.overview` `{}` → `{ items: Array<Omit<Proof, 'tasks'> & { title, proven, trusted }>, counts: Record<Verdict, number>, missing: Array<'tasks' | 'reflection' | 'lessons'> }`, `lessons.setMatch` `{ lessonId, taskId, belongs }`; all user scope.

- [ ] **Step 1: Failing tests** with these exact values:

| before | since | chance | verdict |
|---|---|---|---|
| 3 of 4 | 1 of 11 | 0.033 | `less` |
| 2 of 3 | 1 of 5 | 0.286 | `unclear` |
| 2 of 2 | 0 of 9 | – | `too_early` |
| 3 of 3 | 0 of 4 | – | `too_early` |
| 1 of 4 | 3 of 10 | – | `no_help` |
| 0 of 5 | 0 of 12 | – | `unclear` (there was no trouble to end) |

  Also: the teaching task is left out of *before*, even when its date is after the lesson's. A lesson made from several tasks leaves out only the newest of them. Known and not given → `notGiven`; not known → *since*. Taken out by the user → nowhere. A task counts as trouble on `failure`, on `partial`, and on success with a failed attempt. A deleted task leaves the counts.
- [ ] **Step 2: Implement** with single SQL statements, no loop over lessons in `overview`.
- [ ] **Step 3: Speed test** "500 lessons and 10,000 tasks": overview ≤ 200 ms.
- [ ] **Step 4:** `v proof-count`. Expected: PASS. Commit `feat: count what happened before a lesson and since`.

### Task 6: Judging in idle time

Starts only after the gate in Task 1 has passed.

**Files:**
- Create: `packages/service/src/proof/match.ts`
- Modify: `reflection/tasks.ts`, `reflection/answers.ts`, `reflection/ledger.ts`, protocol settings, `docs/integration.md`
- Test: `packages/service/test/proof-match.test.ts`, client reflection tests (TypeScript and Python)

**Interfaces:**
- Consumes: finder `same_kind` and `matches` (Task 1), `task_matches` (Task 2).
- `nextMatch(ctx): { members: Candidate[]; subject: 'lesson' | 'task' } | null` and `storeMatches(ctx, reflectionId, ids: string[]): 'matched' | 'nothing' | 'refused'`.
- Settings `proof.enabled` (true) and `proof.perDay` (20, 1–200). Day key `reflection.matches`, apart from `reflection.tasks`. `reflection.answer` may return `stored: 'matched'`.

- [ ] **Step 1: Failing tests.** A new lesson is asked about with at most 20 tasks not judged yet, from the 200 newest; a new task with at most 20 active lessons. The task sent holds no outcome, no date and no real id, and its order differs from the order in time. Situations are cut at 300 characters. An answer stores a row for every choice offered, yes or no, so nothing is asked twice. An id that was not offered → `refused`, nothing stored. All 10 or more choices → `refused`: a judge that says yes to everything says nothing. A user's row is never overwritten. A released or expired task is offered again. With `reflection.perDay` used up, matching goes on, and the other way round. A client on protocol 1.6 never gets one. `proof.enabled` off → none. A user-stopped session gets none.
- [ ] **Step 2: Implement.** `same_kind` takes every second turn while it has something to ask. Likeness by words or vectors only decides which choices come first. Aliases map back through `reflection_members`, which keep the order.
- [ ] **Step 3:** `v proof-match reflection` and both client suites. Expected: PASS. Commit `feat: match tasks to lessons while the user is away`.

### Task 7: What a verdict does

**Files:**
- Create: `packages/service/src/proof/act.ts`
- Modify: `learning/lessons.ts`, `learning/experiences.ts`, `catchup/catchup.ts`, protocol, clients
- Test: `packages/service/test/proof-act.test.ts`

**Interfaces:**
- `settleProof(ctx, lessonIds: readonly string[]): void`, called after matches are stored, after the user changes one, and in housekeeping.
- Event `lesson_demoted` gets `by: 'proof'`. `lessons.keep` `{ id }` (user) sets `doubt_kept_at`.
- Catch up: a demoted lesson appears in `learned` as `lesson_no_help`; a trusted one in `needs_you` as `lesson_doubtful`.

- [ ] **Step 1: Failing tests.** `no_help` demotes a proven, untrusted lesson once. Three helpful votes do not promote it again while the verdict stands; they do once it changes. A trusted lesson keeps its place and is asked about once; after `lessons.keep` it is not asked again unless 10 more tasks have come. `less` promotes nothing.
- [ ] **Step 2: Implement.** Commit `feat: a lesson that does not help loses its place`.

### Task 8: The proof card and the Learning view

**Files:**
- Create: `packages/ui/src/views/proof.ts`, `packages/ui/src/views/learning.ts`
- Modify: `ui/src/main.ts`, `ui/src/views/{detail,catchup}.ts`, `ui/src/styles.css`
- Test: `packages/ui/test/{proof,learning,detail,catchup}.test.ts`, browser case

**Interfaces:**
- Consumes: `lessons.proof`, `lessons.overview`, `lessons.setMatch`, `lessons.keep`.
- Produces: `proofCard(p: Proof, { open(id), change(taskId, belongs) }): HTMLElement`.

- [ ] **Step 1: Failing tests.** Exact copy: "Too early to say", "Less trouble since", "No clear change", "Doesn’t seem to help"; "trouble in 3 of 4 tasks"; "The app found it helpful 5 of 6 times."; "This is a count. Something else may have changed too."; "Not given in 2 more tasks: trouble in 1." One square per task up to 40, then "and 12 more". A square is a button named "Trouble: *title*, 3 Dec" or "Went well: …". Trouble is told by shape as well as colour. "Show the tasks" lists them with the outcome and "Not the same kind", which can be undone. The Learning view's top line: "6 lessons: 2 with less trouble since, 1 with no clear change, 3 too early to say." Empty states: no tasks, "This app has not recorded a finished task yet."; reflection off, "Tasks are matched to lessons while you are away. That is switched off in Settings."; no lessons, "No lessons yet. They come from finished tasks."
- [ ] **Step 2: Implement.** Pictures dark at 1280 px and light at 400 px. No animation.
- [ ] **Step 3:** UI and browser tests. Expected: PASS. Commit `feat: the window shows whether a lesson helps`.

### Task 9: Export, guide and 0.10.0

**Files:**
- Modify: `vault/transfer.ts`, `docs/integration.md`, `README.md`, `CHANGELOG.md`, `scripts/torture.mjs`, `docs/stability.md`, every version place (as in 0.9.0)
- Test: `packages/service/test/transfer.test.ts`

- [ ] **Step 1: Failing tests.** An export and import keep matches with who decided, lessons given per task, and marks of what is wrong; answer records are left out. An export from 0.9.0 imports.
- [ ] **Step 2:** Guide: keep `recallId` with the answer, open the window at it, pass `recallIds` with an experience, `setGiven`; what the counts do and do not say. Changelog. Picture of the lesson card for the README.
- [ ] **Step 3:** The torture test also takes a user's "not the same kind" and "wrong" marks into its list of confirmed writes. Full run, seed 2027, both systems; results into the page.
- [ ] **Step 4:** All suites plain and with a key, Python, the 50,000 and 100,000 tests, `npm run release`, the smoke test, and an upgrade check from 0.8.0 and 0.9.0. Expected: all PASS.
- [ ] **Step 5:** Commit `chore: release 0.10.0`. Update the code graph outside the repo. Final review of the whole branch, then stop for the owner's word.
