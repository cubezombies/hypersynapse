# Learning memory: experiences, associative recall, lessons learned — design

Date: 2026-12-22. Status: approved by the owner 2026-12-22 (builder check done; calls marked *(builder-check call)*). Project 2 of 4 (after vault hygiene, v0.3.0). It grew from
"per-app settings (budgets, recall weights)" once the owner set out what the settings are for.

## 1. Intent

HyperSynapse is meant to be the memory and the "neural net" of any AI application: VY today, Kindred next, any
app later. HyperSynapse never has a model of its own. It is the net for whatever model the host app has: the app's
model does the thinking and the distilling; HyperSynapse keeps, connects, strengthens and surfaces what was learned.

The owner's test, a month into use: the app **remembers what worked and stops repeating mistakes**, **learns
new lessons as it creates and fixes things** (for VY: bugs), keeps **knowledge** it gathers (for VY: languages,
tools), and has **material to build new skills** from examples. It should work like real memory: it keeps the
gist of what happened, not the transcript; a similar situation brings back what was done about it; things
that keep proving useful get stronger, and things that stop being used fade.

Why now: VY writes an episode per turn from the prompt alone. That records what was asked, not what the model
thought, tried, got wrong and finally did, which is the part worth remembering. And feedback barely moves
recall: confidence is 10% of the score, and the weights, step sizes and decay are fixed in code for every app.

## 2. Goals

- **Experiences.** A structured record of one finished task: the situation, the approach, what failed and why,
  what worked, the outcome and an optional takeaway. The app's model distils it once per task.
- **Lessons that earn their place.** A model-learned lesson that keeps proving helpful is promoted into a
  "Lessons learned" section of the prompt, above reference memories and never binding. The user can demote it.
- **Associative recall.** A recalled memory brings along what is linked to it (the experience's lesson, the
  fix, the skill) and what has proven useful alongside it.
- **Learned associations.** Memories that help together build an association that strengthens with use and
  fades with neglect ("fire together, wire together"), separate from the deliberate typed links.
- **Lessons that strengthen.** A takeaway that matches an existing lesson reinforces it instead of adding a
  near-duplicate.
- **Per-app learning settings.** Recall weights, budgets, feedback strength, recency fade, association and
  promotion settings live in the vault (the project-1 settings store): the host sets defaults, the user can
  change them in the UI.
- **Explainable recall.** Every recalled memory says why it was picked: its score by signal, and which memory
  brought it in if it came by association.

## 3. Non-goals

- A model inside HyperSynapse, now or later. HyperSynapse groups, counts, links and ranks; it never judges meaning.
- When and how VY (or any app) captures experiences: that is host code, done in each app's own session.
  HyperSynapse supplies the format, the client call and a distillation prompt in the integration guide.
- Drawing learned associations in the Graph view: later, once there is real data (a small follow-up).
- The knowledge library view and skills-with-examples: project 2b, designed after this ships.
- Changing who can approve rules: model rules stay proposals until the user approves them.

## 4. Anti-goals (failure even if it works)

- A model-learned lesson becomes binding, or outranks the user's rules or preferences in the prompt.
- A lesson promotes itself with no visible record (a planted lesson promoted by the model's own feedback).
- With `associations.enabled: false` and no proven lessons, recall ranks memories differently from v0.3.0.
  (With associations on, the default, typed-link spreading is new behaviour and changes results on purpose:
  that is the feature.) *(Builder-check call.)*
- Raw transcripts or chain-of-thought dumps fill the vault: the experience format is the gist, size-capped.
- Associative recall makes recall slow: the 50,000-memory recall bound (100 ms) from project 1 still holds.
- The "Lessons learned" section grows without bound in the prompt.

## 5. Constraints

- Protocol changes are additive: `PROTOCOL_VERSION` 1.2.0; a 1.0/1.1 client still works. Vault `FORMAT_VERSION`
  3 with a migration from 2 (backup before migrating, as today).
- Everything the model writes stays `origin: model`, `trust: untrusted`. Secret scanning applies to every text
  field of an experience.
- Settings go through the existing settings store (host defaults never override the user's choice).
- Nothing depends on embeddings; with embeddings the same features work better.
- Windows first; Node ≥ 25.5; `node:sqlite`; no new runtime dependencies.

## 6. Approaches

**How proven lessons reach the prompt** (owner chose the outcome "earns its place"; the delivery was mine to pick):
1. Always included, like rules — always present, but the prompt grows with every lesson.
2. Relevance only, with a boost — small prompt, but a lesson worded unlike the task is missed.
3. **Both (picked):** a small reserved share always goes to the most-proven lessons; the rest come by
   relevance with a boost. Hard-won lessons always show, and the section stays bounded.

**Where learned associations live** (builder's call, made here):
1. A weight on the existing `links` table — one structure, but links are deliberate and typed; mixing learned
   weights in would make "who made this link" ambiguous and break the protection rule that reads links.
2. **A separate `associations` table (picked):** learned, weighted, decaying; links stay exactly as they are.

**How an experience is stored** (builder's call, made here):
1. A new kind `experience` — a wider change: every kind list, filter, UI badge and retention rule grows.
2. **An `episode` plus an `experiences` row holding the fields (picked):** episodes already flow through
   retention, consolidation and the timeline; the row keeps the fields for display and matching.

## 7. Design

### 7.1 Experiences

`memory.writeExperience` (model scope), exposed as `modelApi.recordExperience` and `userApi.recordExperience`:

```
{ situation: string (1–2,000 chars)        what the task or problem was
  approach: string (≤ 4,000)               what was done, in order
  failed?: Array<{ tried: string (≤ 1,000); why: string (≤ 1,000) }> (≤ 10)
  worked?: string (≤ 4,000)                what finally worked, if anything
  outcome: 'success' | 'partial' | 'failure'
  takeaway?: { title: Title; body: string (≤ 2,000); embedding?: as memory.write }   the lesson, if any
  tags?, links?: as memory.write          e.g. part_of a goal, about an entity
  embedding?: as memory.write             the host embeds the situation text }
→ { memory: Memory (the episode); lesson: { memory: Memory; reinforced: boolean } | null; nearMatches }
```

- The episode's title is the situation's first line (cut to the title limit); its body renders the fields
  under fixed headings (Situation / Approach / What failed / What worked / Outcome), so recall, the UI and
  export all work unchanged. The `experiences` row (memory_id, situation, outcome, data_json) keeps the
  fields for display and for situation matching.
- **Takeaway:** if it near-matches (`findNearMatches` ≥ 0.75 on the takeaway's own title and body, using the
  takeaway's embedding if given, never the situation's) an active lesson, that lesson is **reinforced**:
  linked `learned_from` the new episode, `reinforced_count + 1`, and treated as one helpful use for promotion
  (7.3), at most one reinforcement per lesson per UTC day. It does not change `helpful_count` or confidence.
  *(Builder-check call: a model can reinforce its own lesson, so reinforcement is rate-limited and every
  promotion is an event.)* Otherwise a new lesson is written (model, untrusted) and linked
  `learned_from` the episode. Either way the episode is linked to the lesson.
- `userApi.recordExperience` writes `origin: user, trust: trusted` (and a trusted lesson); `modelApi` always
  untrusted.
- An experience with `outcome: failure` and a takeaway is the main way an app "stops repeating mistakes".
- Size caps keep it the gist; anything over is refused with `INVALID_PARAMS`, never truncated silently.

### 7.2 Recall: weights, settings and explanations

Recall keeps today's shape and adds, per item, `why: { similarity, text, confidence, recency, association,
via: string | null }` (the weighted contributions; `via` is the memory that brought it in by association).
Rules and reserved lessons, which no query reached, carry `why: null`.

Score of a directly reached memory: `w.similarity·v + w.text·t + w.confidence·c + w.recency·r`, with
`r = exp(-age / recencyDays)`. In text mode the similarity weight is dropped and the rest are rescaled to sum
to 1. The defaults (0.5 / 0.3 / 0.1 / 0.1, recencyDays 90) reproduce v0.3.0's direct scores exactly in both modes.

`tokenBudget` becomes optional on `recall`; when omitted, the vault's `recall.tokenBudget` applies. `limit`
likewise falls back to `recall.limit`. Values passed on the call always win.

### 7.3 Lessons learned (earns its place)

- A **lesson** (kind `lesson`, active) is **proven** when its net helpfulness **since its last state change**
  (helpful feedback + reinforcements − unhelpful feedback, counted from creation or the last demotion) reaches
  `lessons.promoteAfter` (default 3). It drops back to unproven after `lessons.demoteAfterUnhelpful`
  (default 2) unhelpful recalls in a row (a helpful one resets the streak), or when the user demotes it.
  Either demotion restarts the count, so a lesson cannot flap straight back. The service stores the state
  (proven flag, count since last change, unhelpful streak, last change time). *(Builder-check call.)*
- Promotion and demotion are recorded as events (`lesson_promoted`, `lesson_demoted`) with the counts, shown
  in the timeline. At most `lessons.promotePerDay` (default 5) promotions per UTC day; a lesson over the cap
  stays eligible and is promoted on its next feedback or by the daily housekeeping run, whichever comes first
  on a day with room. *(Builder-check call.)*
- The user can also confirm a lesson (existing `memory.confirm`), which makes it trusted and protected. A
  trusted lesson counts as proven without the count and is never demoted automatically.
- Recall returns a new `lessons` list, before `memories`. Budget order: rules (as today, always), then the
  lessons section, then memories. The whole lessons section is capped at `lessons.share` (default 0.15) of
  `tokenBudget`; tokens it leaves unused go to memories. Lessons count in `usedTokens` but not in `limit`.
  *(Builder-check call.)*
  1. **Reserved:** up to `lessons.reserved` (default 3) proven lessons with the highest net helpfulness
     (trusted ones first), whatever the query.
  2. **Relevant:** proven lessons the query reaches, in score order, until the share is used. A proven lesson
     that does not fit competes in `memories` like any other. *(Changed in the final review: staying out of
     both lists made a long or crowded-out lesson vanish exactly when it had proven useful.)*
- `formatForPrompt` gains a section between preferences and reference:
  `## Lessons learned (from this app's experience — follow when relevant; rules and user preferences come first)`.
  All text in it goes through the same escaping as every other section, and each lesson is put on one line: it is
  model-written text outside a `<memory>` block, so it must not be able to start a section. *(Final review.)*

### 7.4 Associative recall and learned associations

- **Learned associations:** table `associations(a, b, strength REAL, uses INTEGER, updated_at)` with `a < b`.
  `recall.feedback` with `helpful: true` and 2–10 memory ids strengthens every pair:
  `strength += step·(1 − strength)` (default step 0.2, a new pair starts at 0); `helpful: false` only weakens
  pairs that already exist: `strength −= step·strength`. With more than 10 ids the per-memory counts update
  as today but no associations change. HyperSynapse cannot tell whether the ids came from one recall and does not
  try. *(Builder-check call.)*
  Strength fades on read: `strength·exp(−age / associations.fadeDays)` (default 60). Housekeeping deletes
  associations under 0.05 or touching archived or deleted memories.
- **Spreading:** after direct scoring, the top `associations.spreadFrom` (default 5) memories pass activation
  to their neighbours through typed links (`learned_from`, `derived_from`, `part_of`, `about`, `related`;
  never `contradicts` or `supersedes`) and learned associations. A neighbour's association score is
  `parent score × edge strength × associations.spread` (default 0.3; a typed link counts as strength 1). One
  hop only. A memory keeps the higher of its direct and association scores. A neighbour must be active and
  pass the call's `kinds` filter; rules never come in this way (they are already in `rules`); a proven
  lesson goes to `lessons`. It competes for the budget like any memory and counts as recalled (count,
  `markUsed`, recall event). *(Builder-check call.)*
- Bound: spreading follows at most `spreadFrom × 20` edges per recall, chosen among active neighbours from the
  newest 50 links per type and direction and the 50 strongest associations of each source. *(Final review.)* The 50,000-memory recall test from
  project 1 is extended with 50,000 associations and must still answer within 100 ms.
- `associations.enabled: false` turns spreading and learning off for an app.

### 7.5 Settings (all per vault, host-default and user-editable)

| Key | Default | Range |
|---|---|---|
| `recall.tokenBudget` | 2000 | 0–200,000 |
| `recall.limit` | 20 | 1–50 |
| `recall.weights` | `{ similarity: 0.5, text: 0.3, confidence: 0.1, recency: 0.1 }` | each 0–1, sum > 0 (rescaled) |
| `recall.recencyDays` | 90 | 1–3650 |
| `feedback.helpfulStep` / `feedback.unhelpfulStep` | 0.05 / 0.1 | 0–0.5 |
| `lessons.promoteAfter` | 3 | 1–100 |
| `lessons.demoteAfterUnhelpful` | 2 | 1–100 |
| `lessons.promotePerDay` | 5 | 0–100 (0 = never promote) |
| `lessons.reserved` | 3 | 0–20 |
| `lessons.share` | 0.15 | 0–0.5 |
| `associations.enabled` | true | |
| `associations.step` | 0.2 | 0.01–1 |
| `associations.spread` | 0.3 | 0–1 |
| `associations.spreadFrom` | 5 | 0–20 |
| `associations.fadeDays` | 60 | 1–3650 |

### 7.6 UI

- Settings view: a "Recall and learning" section with these settings, same source labels and save rules.
- Memory detail: a "proven lesson" badge, the counts behind it, and **Demote**; an experience shows its
  fields under their headings.
- Timeline: `Lesson promoted: <title>` / `Lesson demoted: <title>`.
- Recall explanations are visible wherever the UI shows a recall result (none today; the data is in the API).

### 7.7 Integration guide

A section "Teaching your app": when to record an experience (once per finished task, not per turn), a
distillation prompt any host model can use, how to send recall feedback with the ids that helped together,
and how the "Lessons learned" section reads in the prompt. Generic, with VY and Kindred as examples.

## 8. Testing

- With `associations.enabled: false` and no proven lessons, the default weights reproduce v0.3.0 ranking
  exactly (same order and scores on a fixed seeded vault, both modes).
- Experience round trip; takeaway reinforces a near-match lesson instead of duplicating it; caps refused.
- Promotion after 3 net helpful, demotion after 2 unhelpful in a row, per-day cap, user demotion pin,
  events written; reserved lessons respect `lessons.reserved` and `lessons.share`.
- Associations strengthen, weaken, fade and are pruned; spreading brings a linked fix in with `via` set and
  never follows `contradicts`/`supersedes`.
- 50,000 memories plus 50,000 associations: recall under 100 ms.
- `formatForPrompt` section order and escaping; a 1.1.0 client still passes `hello` and `recall`.

## 9. Left to the builder

- Table and column names, exact event payloads, how promotion state is stored (columns or derived).
- The distillation prompt's wording (the guide is reviewed with the docs).
