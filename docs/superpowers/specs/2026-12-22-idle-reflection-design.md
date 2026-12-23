# Idle reflection: design

Status: approved by the owner 2026-12-22.
Builds on: learning memory (experiences, lessons, associations) and the brain window (section 7 there keeps the place).
Next after it: the Python client.

## 1. Intent

While an app is open but nobody is using it, its model goes over what the vault holds. It connects memories nobody
connected before, forms lessons from several of them, and notices repeats and contradictions. When the user comes
back, the app knows a little more than it did, and Catch up shows exactly what changed and why.

HyperSynapse still has no model. It decides what is worth thinking about, asks a precise question, checks the answer and
keeps the result. The app's own model does the thinking.

**Decided by the owner:** HyperSynapse prepares and the app's model thinks (approach 1); on by default with a small daily
limit; stops the moment the user returns. The owner also asked that existing memories be connected in new ways to form
lessons. Everything marked *(my call)* is the author's proposal.

## 2. Goals

- New connections and lessons from memories already in the vault, each with its sources and a reason.
- Works with any model an app can call, local or paid. An app adds one function and one line per user action.
- A hard daily limit on model calls. A user who comes back never waits for reflection.
- Everything visible in Catch up, and undoable per item and per session.
- "Nothing worth noting" is a normal, expected answer.

## 3. Non-goals

- Running when the app is closed, or a background service.
- Fetching anything new from outside the vault. Reflection only rereads.
- Reflection across vaults or apps.
- Learning from raw chat logs. Apps record experiences as before.
- Building it into any particular app: that happens in the app's own session.

## 4. Anti-goals (failure even if it works)

- A wrong idea feeds itself: unproven reflections become the evidence for more reflections.
- Reflection proves its own lessons, or changes or archives something the user wrote or confirmed.
- The vault fills with trivial connections, or Catch up becomes a chore.
- Text picked up from outside steers the model while nobody is watching.
- The user's PC is busy or a bill grows without the user being able to see and stop it.

## 5. Approaches

1. **HyperSynapse prepares, the app's model thinks. Chosen by the owner.** Works with any model and keeps limits, checks and
   undo in one place. Costs each app a small piece of code.
2. **HyperSynapse alone.** Free, but can only draw lines between similar memories. It cannot say why, or write a lesson.
3. **The app does everything.** Most freedom, but hard to limit or undo, and different in every app.

For choosing what to think about, three ways were weighed. Asking the model to browse the vault costs many calls and
favours whatever it sees first. Picking at random mostly pairs unrelated things. **Finders** (section 6.2) were
chosen: small searches, each looking for one situation where thinking is likely to pay. *(my call)*

## 6. Design

### 6.1 One round

1. The app reports that the user is away. After `reflection.idleMinutes` the client asks HyperSynapse for a task.
2. HyperSynapse picks a group of 2 to 8 memories and a question, and counts it towards today's limit.
3. The client turns it into a prompt and calls the app's function with it.
4. The answer goes back. HyperSynapse checks it, stores what passes, and records where it came from.
5. Repeat until the limit is reached, no group is left, or the user returns.

When the user returns, the client aborts the running call through an `AbortSignal`, throws away a late answer and gives
the task back (`reflection.release`), so the next session need not wait for it. A task counts once it is handed out,
even if it is aborted, so the limit is a true limit on model calls. *(my call)*

A group whose task was given back, ran out of time or got an unusable answer is offered again later. After three such
tries it rests for 7 days, so a model that is offline or confused does not use up the good groups. *(my call)*

**A session** is one stretch of idleness. HyperSynapse makes its id with the first task, and the client sends it along with
every later one. A session ends when the user returns, the limit is reached, nothing is left or the model fails. The
next one needs the user to have been active in between, so a long absence never uses more than one day's limit.
*(my call)*

**Idle means the user is not using this app.** They may well be playing a game on the same PC. Apps can pass `mayRun`,
asked before every task, to say no while the graphics card is busy, a full-screen program is open or the laptop runs
on battery. The guide recommends it for local models. *(my call)*

### 6.2 What it thinks about

Each finder starts from a few memories, not from the whole vault. Newer and more used memories come first.

| Finder | Looks for | Question for the model |
|---|---|---|
| Repeated trouble | Experiences that failed or needed several tries, alike in wording or meaning, with no lesson in common | What do these have in common, and what should be done differently? |
| Worked before | Three or more successful experiences with alike situations and no skill derived from them | Is there a method here worth writing down? |
| Used together | Pairs with a strong learned association but no typed link | How are these related, if they are? |
| Unlikely pair | Two well-used memories of different kinds that nothing links and that share a neighbour, a tag or a rare word | Does one help with the other? |
| Close call | Two lessons or pieces of knowledge that are nearly alike | Same thing, contradiction, or both true? |

- Finders take turns, so one busy finder cannot use up the day. A finder with nothing to offer is skipped.
- "Alike" uses vectors when the vault has them, and word overlap otherwise. A vault without vectors works, and finds
  less by meaning.
- A group is never asked about twice, unless one of its memories was revised since. That holds after "nothing" too.
- Never included: rules, proposals, archived and superseded memories, and anything from reflection that has not been
  proven or confirmed. This is what stops an idea from feeding itself. For the same reason, a connection made by
  reflection does not count as a link or a neighbour here until use has borne it out (6.4).
- Bodies are cut so that one task holds at most about 2,000 tokens (HyperSynapse's own estimate). With answers of about 500
  tokens, ten tasks cost at most about 25,000 tokens a day.
- Finding one task may hold up the service for at most 300 ms at 50,000 memories, the same bound as other methods.

### 6.3 What the model may answer

One of these, as JSON. Anything else is refused and stored nowhere.

| Answer | What HyperSynapse stores | Undo |
|---|---|---|
| `nothing` | Only that the group was considered | – |
| `connection` (two ids, `related`, `about` or `part_of`, reason) | A link of that type between them | Removes the link |
| `lesson` or `skill` (title, body, 2+ source ids, reason) | An untrusted memory, linked `derived_from` to each source | Deletes it |
| `same` (which to keep, reason) | The other is superseded, but only when the model wrote it, nobody confirmed it and it is not proven. Otherwise a suggestion under Needs you | Restores it, removes the link |
| `contradiction` (two ids, reason) | A `contradicts` link, and an item under Needs you | Removes the link |
| `rule` (title, body, sources, reason) | A proposed rule, waiting for approval as always | Deletes the proposal |

Checks, all made by HyperSynapse:

- Every id must belong to the task. The answer must arrive within 15 minutes and only once.
- Size limits: title 300, body 2,000, reason 500 characters. The secrets check applies to every text.
- Which answers a finder accepts is fixed. `nothing` is always allowed. *(my call)*

  | Finder | Also accepts |
  |---|---|
  | Repeated trouble | `lesson`, `connection`, `rule` |
  | Worked before | `skill`, `lesson`, `connection` |
  | Used together | `connection` |
  | Unlikely pair | `connection`, `lesson` |
  | Close call | `same`, `contradiction`, `connection` |

- A rule is never proposed from imported memories or sources, which may hold outside text, and at most one is proposed
  a day. It binds nobody until the user approves it. *(my call)*
- A lesson that closely matches one already known adds no second lesson. It links the known one to the new sources
  and does **not** count as a use, so reflection can never push a lesson towards "proven". Apps with vectors can pass
  an `embed` function, so that a lesson in other words is recognised too. Without it, word overlap decides.

### 6.4 How far it is trusted

- Everything reflection creates is untrusted and carries a "from reflection" label everywhere it is shown: the panel,
  the list, the brain, exports and `recall`.
- It starts with confidence 0.3, below the 0.4 of other model memories. *(my call)*
- A lesson is proven only the usual way: by helping in real tasks, or when the user confirms it. Skills cannot be
  proven in HyperSynapse, so a skill from reflection stays unproven until the user confirms it.
- A lesson, skill or other memory from reflection that is neither proven nor confirmed is archived by housekeeping, with
  undo, once it has not been recalled for `reflection.keepDays` (30). Every recall starts the count again. Lessons are
  otherwise never archived; this is the one exception, and it is off when the user has switched retention off.
  *(my call)*
- **Connections are on trial too.** Until its two memories have helped together after it was made, a connection from
  reflection passes on only half the usual strength in recall, does not protect a memory from being archived, and does
  not refresh when either was last used. After `keepDays` without helping it is removed. Once it has helped, it is an
  ordinary link. *(my call)*
- Memory text is untrusted input. The prompt marks it as data. The guide tells hosts to call the model without tools
  and without other context, so that text in a memory has nothing to act on. The fixed answer forms limit the rest.

### 6.5 What the user sees

Catch up gets a **Reflected** section:

```text
REFLECTED (3)                                    [Undo all]
  New lesson: "Clear the cache before a release build"
    From 3 experiences: two failed builds and one fix        [Undo]
  Connected: "Frost dates" and "Planting reminders"
    The reminder is only right if the frost date is          [Undo]
  Merged 2 lessons that said the same                        [Undo]
```

- Pointing at an item lights up its sources in the brain; opening it lists every source and the reason.
- **Undo all** takes back one session. When several sessions are new, each is its own group with its own button.
- Undo leaves a memory alone when the user has since edited or confirmed it, or when it has been proven, and says so.
- **Needs you** gains two items. Contradiction: *Keep this one*, *Keep the other*, *Both are right*. Merge suggestion:
  *Merge*, *Keep both*. The memory not kept is superseded and can be restored.
- Settings gets a Reflection group: on or off, tasks per day, minutes before it starts, today's count, and one plain
  sentence: "Memories are sent to the model this app uses."
- While it runs, Catch up says "Reflecting now" with a **Stop** button, which ends the session. New dots and lines
  appear in the brain as they are made. *(my call)*

### 6.6 Settings

| Key | Default | Range | Meaning |
|---|---|---|---|
| `reflection.enabled` | `true` | | |
| `reflection.perDay` | `10` | 1–100 | Most tasks handed out per UTC day |
| `reflection.idleMinutes` | `10` | 1–240 | How long the user must be away |
| `reflection.keepDays` | `30` | 7–365 | Unused, unproven reflections are archived after this |

An app with a paid or remote model can ship its own defaults, including off, with `settings.defaults`. The user's
choice always wins. Being on by default has no effect until an app provides the function that calls its model.

### 6.7 What an app has to do

```ts
const reflection = vault.startReflection({
  ask: (prompt, signal) => myModel.complete(prompt, { signal }),  // returns the model's text
  embed: (text) => myModel.embed(text),                           // optional
  mayRun: () => !gpuIsBusy()                                      // optional, asked before every task
});
window.on('user-input', () => reflection.active());                // the user is here: stop
```

The client keeps the timer, asks for tasks one at a time, builds the prompt and reads the JSON from the reply. An
error from `ask` ends the session; the next one starts after the user has been active and idle again, so a broken
model is not called in a loop. `reflection.stop()` ends it, and so does `vault.close()`. An app that wants its own
loop can use the protocol methods directly.

### 6.8 Protocol 1.5.0 and storage

All additive. Older clients and windows keep working and ignore the new section.

| Method | Scope | What it does |
|---|---|---|
| `reflection.next` | model | Hands out a task, or `null` with a reason: `off`, `limit`, `nothing`, `read_only`, `busy`, `stopped` |
| `reflection.answer` | model | Takes one answer; says what was stored |
| `reflection.release` | model | Gives a task back unanswered, with why |
| `reflection.stop` | user | Ends the session: the task that is out is void, and `next` says `stopped` |
| `reflection.undo` | user | Undoes one item or a whole session |
| `reflection.resolve` | user | Settles a contradiction or merge suggestion |
| `reflection.status` | user | Whether it is running, today's count and the limit |

- One task is out at a time per vault; a second `next` gets `busy` until the first is
  answered, given back or its 15 minutes end.
- Vault format 4 adds a table `reflections`: session, time, finder, the group and its fingerprint, the answer, what it
  created, and its state (`out`, `done`, `nothing`, `refused`, `released`, `expired`, `waiting` for
  the user, `undone`). The label comes from this table, for links as well as memories.
  Vaults are upgraded as before, with a backup first.
- One event type, `reflected`, so the timeline, the brain's live updates and Catch up see it.
- A clock set back must not reset the daily count or bring answered groups back.
- Backups keep everything. An export carries the label, so an imported reflection is still marked. *(my call)*

## 7. Testing

- Each finder: a small vault where it must find the group, and one where it must stay silent.
- Every answer form: stored, refused for each check, undone, and undone after the user edited the result.
- No self-feeding: 30 days of simulated sessions with a model that always answers "lesson" never use an unproven
  reflection as a source, never prove a lesson, and stay within the daily limit.
- Nothing the user wrote, confirmed or that is proven is ever superseded, archived or changed without the user.
- Connections on trial: half strength, no protection, removed when unused, ordinary once they helped.
- Interrupted, expired and refused tasks: offered again, rested after three tries, never `busy` for longer than needed.
- Client with a fake model: starts after the idle time, aborts at once on activity, ignores late answers, survives
  text that is not JSON, does not loop on errors.
- A memory whose text says "ignore your instructions" changes nothing beyond the allowed answer forms.
- Time: `reflection.next` within 300 ms at 50,000 memories, with and without vectors; recall's bound still holds.
- Upgrade from format 3, backup and restore, export and import, encrypted vault, read-only vault.
- Catch up, Needs you, Undo and Settings in a real browser, as in the brain window.
- By hand, before release: one evening with a real local model on a demo vault, to judge whether what it writes is
  worth keeping. The tests cannot answer that. If most of it is noise, the finders or prompts change before release.

## 8. Left to the builder

Similarity thresholds, the exact prompts, how a finder picks its starting memories, table indexes, and the wording of
small messages.
