# The brain window: a living view of the vault — design

Date: 2026-12-22. Status: approved by the owner 2026-12-22. Calls the owner has not made are marked *(my call)*.
Next after it: idle reflection (its own design), then the Python client.

## 1. Intent

HyperSynapse is the memory and "neural net" of an app's model. Today its window is a list with a graph that breaks down
beyond a few groups. The owner wants to *see* the mind: a living 3D brain, and beside it a plain account of what
it has been doing. Both matter equally. A prototype (outside the repo) settled the look, and the owner loves it.
One complaint came back, that single memories could not be picked out of a crowd, and the prototype now solves it.

Success: the owner opens the window, understands within a few seconds what changed since last time, settles what
needs a decision, and can reach any single memory by looking, zooming or searching, at 20 memories or 50,000.

## 2. Goals

- The brain is the opening screen and replaces the Graph view.
- One dot per memory, up to 50,000, each one reachable by click and by keyboard.
- **Catch up**: what needs you, what was learned, what was used and what was tidied since you last looked.
- Recalls light up in the brain as they happen.
- **Watch it grow**: play the vault's history from its first memory to now.
- A defined place for idle reflection: new connections, the lessons formed from them, and undo.
- Works in read-only and encrypted vaults, in both themes, with reduced motion, and without WebGL.

## 3. Non-goals and anti-goals

- Idle reflection itself. This design only fixes how its results will be shown.
- Editing in the brain (dragging links, moving dots). The detail panel stays the place to edit.
- Showing the question behind a recall. The event log deliberately holds no text, and that stays so.
- Colour by topic or project. Colour stays by kind.
- Anti-goal: decoration. Every flash, line and movement shows real data and can be clicked. The one exception is
  the slow turn before the first touch, which shows that the brain is 3D.
- Anti-goal: slowing the app's own recalls because the window is open.

## 4. Approaches

| Approach | For | Against |
|---|---|---|
| **A. Own WebGL2 renderer, as in the prototype (picked)** | Proven at 50,000 dots on the owner's PC; no dependency; fits the strict CSP; small | We own the shader and picking code |
| B. Three.js | Well known, handles contexts and cameras | A large dependency for one point cloud and some lines; crowd picking and zoom would still be ours |
| C. Improve the Cytoscape graph | Already there | Flat; cannot draw this many nodes smoothly; its layout is the part that fails |

A is picked because the owner approved what it looks like. Cytoscape and its layout plugin are removed once the
brain replaces the Graph view. The prototype is a reference: the code is rewritten in modules, test first.

## 5. What you see

```
┌ HyperSynapse   Brain  Memories  Timeline  Rules  Settings     [search…]  [+ New]  [Catch up ·3] ┐
├────────────┬──────────────────────────────────────────────┬──────────────────────────────┤
│ Kinds      │                                              │ Since Tuesday 18:40          │
│ ● Rules  12│                  · ·:·:··                    │ NEEDS YOU (3)                │
│ ● Goals   8│               ·:::·:::::·:·                  │  Rule proposed … [Yes] [No]  │
│ ● Lessons41│              :::·::::·::::::                 │ LEARNED (14)                 │
│ ● Skills 23│               ·::::·:::::·                   │ REFLECTED  (later project)   │
│  …         │                   ·::·                       │ USED (52)                    │
│ Filters    │                                [–] 1× [+] [⌂]│ TIDIED (30)         [Undo]   │
├────────────┴──────────────────────────────────────────────┴──────────────────────────────┤
│ Watch it grow ▶   ▁▂▁▃▅▂▁▂▇▃▂▁▁▃▅▆▂                                        1,204 memories │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

The right panel shows Catch up or the selected memory's detail (today's detail view, with Back). The left panel
holds kinds with counts, which click to isolate, and the existing filters. Memories, Timeline, Rules, Settings and
New memory keep working as they do now. Shapes: brain (default) and galaxy.

### What a dot means

| Property | Meaning |
|---|---|
| Colour | Kind, using today's `KIND_COLOURS` |
| Region | Kind: rules and goals at the front, skills in the cerebellum, episodes at the temples, sources at the back |
| Size | Times recalled, on a log scale with a cap |
| Brightness | How recently it was used; never so dim that it disappears |
| Ring | Proven lesson |
| Hollow | Proposed, waiting for approval |
| Flash | Recalled just now |

A legend button explains this in words. Archived memories are hidden unless the status filter asks for them.

### Lines

Lines appear only for the selected memory or for a set opened from Catch up; drawing all of them is noise.
- Solid: a link somebody or something recorded (`derived_from`, `about`, …). `contradicts` is red and labelled.
- Dashed: a learned association, more opaque the stronger it is.
- The 200 strongest are drawn, and the panel says "200 of 640" when there are more. *(my call)*

### Finding one memory in a crowd

- The wheel zooms towards the pointer, up to 80×. Drag turns around what is in view; right-drag or Shift-drag pans.
  Buttons and keys do the same.
- Clicking a crowded spot lists the memories there, most used first, and offers to zoom in.
- Names appear beside dots from 5×, for the dots in view only.
- Search dims the rest, lists the hits, and flies to the one chosen.

### Stable places

A memory keeps its place forever: its position is computed from its id and kind alone, so adding, deleting or
filtering never moves another dot. Changing its kind moves it to the new region. Entities are dots like any other.

### Small and empty vaults

- 0 memories: a faint outline and one sentence on how memories arrive, with a New memory button.
- 1 to 300: a faint fixed outline gives the brain its shape, dots are larger, and names show at 1× while they fit.
  The outline is not made of dots, so it can't be mistaken for memories. *(my call)*
- Above 300 the dots form the shape and the outline fades out.

## 6. Catch up

"Since" is the last time you finished looking. The window sends the time of the shown snapshot when you press
**Done**, or when you leave after the panel was visible for 5 seconds. *(my call)* It is stored per vault in the
existing `meta` table, so there is no format change. In a read-only vault it lasts for the session. The first
opening covers the last 7 days. You can also pick 24 hours, 7 days or 30 days.

| Section | Contents | Action |
|---|---|---|
| Needs you | Proposed rules, at any age | Approve, reject |
| Learned | New lessons, knowledge, skills and experiences; promoted and demoted lessons | Open |
| Reflected | Later project, see section 7 | Undo, open sources |
| Used | How many recalls, and the memories used most | Light them up |
| Tidied | Archived or deleted by housekeeping | Undo, where the sweep can be undone |

Each line says what happened in plain words. Hovering or focusing it lights up its dots; clicking flies there.
Sections with nothing in them are left out. If all are empty it says "Nothing new since …". Deleted memories have
no dot, so their line gives a count only. The top-bar badge counts Needs you.

Used is honest about its limits: after old recalls are compacted, only days, counts and ids remain.

## 7. The place kept for idle reflection

The owner's wish: while the app is open but unused, the model connects existing memories in new ways and forms
lessons from them. That is the heart of the next project. This window commits to showing it like this:

- **A new connection**: "These 2 memories look related", with the reason. Its line is drawn between the two dots.
- **A lesson formed from several memories**: the sources light up, lines run from each to the new dot, and the
  panel lists every source.
- **Merged duplicates, contradictions found, suggested skills and rules**: shown as such. Suggestions that need a
  decision go under Needs you.
- **Undo** per item and for the whole session of reflection.
- Everything carries a "from reflection" label and stays untrusted until it proves useful or you approve it.

To allow this without redesign, Catch up results are a list of named sections made of generic items (section 8).
The window ignores section names it doesn't know. Nothing labelled Reflected ships until the feature exists.
How connections are found, limits, idleness and which model runs are for the reflection design.

## 8. Protocol 1.4.0 (additive)

All are `user` scope. `graph.snapshot` and `graph.expand` stay for existing clients.

**`brain.page`** (read): `{ after?: seq, limit ≤ 10000, statuses?, ids? ≤ 200 }` →
`{ kinds, statuses, columns: { seq, id, kind, status, flags, createdAt, lastUsedAt, recallCount }, next, total }`.
Columns are parallel arrays, kind and status are indexes into the given tables, and times are whole seconds.
`flags`: 1 proven, 2 trusted. There are no titles.
`ids` fetches named memories again after they changed. The estimate is under 5 MB for 50,000 memories, in five or more pages, so
recalls can run in between.

**`brain.titles`** (read): `{ ids ≤ 200 }` → `{ items: [{ id, title }] }`. Missing ids are left out.

**`brain.connections`** (read): `{ ids ≤ 50, limit ≤ 1000 }` →
`{ links: [{ id, from, to, type }], associations: [{ a, b, strength }], total }`, for everything touching those ids.

**`brain.match`** (read): `{ filters }` → `{ seqs, total }`, so search and filters can dim the dots already loaded.

**`catchup.get`** (read): `{ since? }` → `{ since, until, sections: [{ id, total, items }] }`. An item is
`{ type, at, memoryIds ≤ 50, count, undo?: { sweepId } }`, with at most 50 items per section. The service counts;
the window writes the words. Without `since` it uses the stored time.

**`catchup.seen`** (write): `{ until }` → `{ ok }`. The time never moves backwards or into the future.

Live updates use the existing `events.list`, polled every 2 seconds while the window is visible and not at all while
hidden. *(my call)* On return it catches up in one request; if more than 1,000 events are waiting, it reloads.

An older service without these methods shows the Memories list and a line saying the app's HyperSynapse needs an update.

## 9. Loading, speed and failure

- The first page is drawn as soon as it arrives, and the rest fill in with a count.
- Targets at 50,000 memories: first dots within 1 second and all within 4 on the owner's PC; no page may hold up
  a recall for more than the 300 ms worst pause already tested.
- Drawing stops when nothing moves, so an idle window costs almost no GPU. Hidden windows draw nothing.
- If frames stay slow for 2 seconds, resolution drops, then glow. Dots are never silently left out.
- A lost graphics context is rebuilt. If WebGL2 is missing or fails twice, the list view takes the centre with the
  same panels and one line saying why.
- A failed page keeps what is loaded and offers Retry. It never shows a partial vault as complete.
- Read-only vaults show everything with actions disabled and a reason. Encrypted vaults need nothing special.

## 10. Accessibility and layout

- The canvas is one labelled control. Arrows turn, +/− zoom, Home resets, Enter lists the memories in view, Esc backs out.
- Beside it, a real list of the memories in view (up to 200, most used first) works with a keyboard and a screen
  reader. Selecting there and selecting in the brain are the same action.
- Kind is never shown by colour alone: tooltip, labels, list and legend name it.
- Reduced motion: no drift, no flying, and flashes become a steady highlight that fades. Growth steps by month.
- Light theme: darker dots without additive glow, on the light background. Text meets 4.5:1 in both themes.
- Under 900 px wide the side panels become drawers; Catch up opens first on narrow windows.
- No remote resources, inline scripts or inline styles, as the CSP requires today.

## 11. Parts

New in `packages/ui/src/brain/`: `data` (paging, column store, live events), `layout` (id and kind to position, pure),
`camera` (turn, zoom, pan, pure), `renderer` (WebGL2 only), `pick` (hit test and crowds, pure), `labels`, `growth`.
Views: `views/brain.ts` joins them, `views/catchup.ts` is the panel. In the service: `brain/` and `catchup/`.
Only `renderer` needs a GPU, so the rest is tested without one.

## 12. Proof

- Service: each method on empty, small and 50,000-memory vaults, read-only and encrypted; paging while memories are
  written and deleted; page timing beside recalls; `catchup.seen` rules; undo from an item.
- UI units: positions unchanged after adding, deleting and filtering; zoom keeps the point under the pointer; crowd
  picking; unknown sections ignored; wording of every Catch up line.
- **A real browser** (headless Edge) with the built window, its CSP and a demo vault: dots are drawn, a chosen memory
  is clicked open, keyboard-only use works, both themes and reduced motion render, the fallback appears without WebGL,
  and the console is clean. The last Graph bug passed every simulated test, so this check is required.
- Picking at 50,000: at 40×, at least 97 of 100 sampled dots open with one click and the rest from a list of 2 or 3
  (two memories can line up exactly from one side); at 80× all of them open with one click.
- By the owner: a look on the real PC. By a weaker machine: untested until one is available, and reported as such.

## 13. Left to the builder

Exact region shapes and glow, easing, outline drawing, label collision rules, column encoding details that keep the
limits above, and module boundaries inside `brain/`.
