# Brain Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HyperSynapse's window opens on a living 3D brain of up to 50,000 clickable memories, with a Catch up panel beside it.

**Architecture:** The service gains six additive methods (protocol 1.4.0) that serve compact columns and a counted "since last time" summary. The window keeps those columns in typed arrays; position, camera and picking are pure functions, and one module talks to WebGL2. The brain replaces the Graph view, and Cytoscape is removed.

**Tech Stack:** TypeScript, zod, better-sqlite3-multiple-ciphers, Vite, vanilla DOM, raw WebGL2, vitest + jsdom, headless Edge or Chrome over its debugging protocol (Node's own `WebSocket`).

**Spec:** docs/superpowers/specs/2026-12-22-brain-window-design.md

**Prototype (reference, not in the repo):** `<scratch>/hypersynapse-brain/index.html`. Its shaders (`P`, `Q`), `brainPoint`, `place`, `zoomAt`, `flyTo`, `pile`, `aim` and `labels` are what the owner approved. Match how they look and behave; rewrite them typed and split up.

## Global Constraints

- Protocol becomes **1.4.0**, additive only. Vault format stays **3**. `graph.snapshot` and `graph.expand` stay.
- New methods are `user` scope. All but `catchup.seen` go in `READ_METHODS`.
- No new dependency. `cytoscape` and `cytoscape-fcose` are removed.
- The CSP in `packages/ui/index.html` does not change. No inline scripts, no `style="…"` in markup, no `innerHTML` with data; setting `element.style.x` from code is allowed.
- Memory text reaches the page only through `el()` / `textContent`.
- Limits: page 10,000; `ids` 200; titles 200; connections 50 ids and 1,000 rows; Catch up 50 items per section and 50 ids per item; lines drawn 200; zoom 1 to 80; names from 5×; poll 2 s; small vault ≤ 300.
- Kind colours: today's `KIND_COLOURS`. Reduced motion, both themes and 4.5:1 text contrast apply to every task that adds UI.
- Every animation shows real data and is clickable, except the slow turn before the first touch.
- UI tasks (5 to 8): load the `ui-ux-pro-max` skill first and run its pre-delivery checklist at the end.
- Run slow test groups in parallel, but the `50,000` timing tests alone. Files are LF.
- Commits end with the session's attribution line. No push, merge or release without the owner's word.

## Review Focus

1. **The vault changes while it is loading or open** (written, deleted, restored from backup): no duplicate, missing or ghost dots, and a restore reloads everything. → Tasks 1 and 4
2. **Clock trouble**: a last-seen time in the future, or memories dated in the future, must not hide news or break "Watch it grow". → Tasks 2 and 6
3. **The host drops error codes** (Electron does): "older service" is decided by the version in `hello`, never by an error code. → Task 8
4. **Switching views quickly or closing mid-load**: no leaked timers, listeners or graphics contexts, and no late answer painting over another view. → Tasks 4 and 6
5. **Hostile or odd titles** (markup, right-to-left text, 200 characters, emoji): shown as text and cut off neatly. → Task 6

## File map

| File | Responsibility |
|---|---|
| `packages/protocol/src/methods.ts`, `constants.ts` | The six methods, `BRAIN_FLAGS`, version |
| `packages/service/src/brain/brain.ts` | `brain.page`, `brain.titles`, `brain.connections`, `brain.match` |
| `packages/service/src/catchup/catchup.ts` | `catchup.get`, `catchup.seen` |
| `packages/service/src/graph/graph.ts` | Export the existing `where()` for reuse as `filterSql` |
| `packages/client-ts/src/apis.ts`, `packages/ui/src/bridge.ts` | One function per new method |
| `packages/ui/src/brain/kinds.ts` | Label, dark and light colour, region centre per kind |
| `packages/ui/src/brain/layout.ts` | id + kind → position; surface outline |
| `packages/ui/src/brain/camera.ts` | Turn, zoom, pan, projection |
| `packages/ui/src/brain/pick.ts` | Hit test, crowds, what is in view |
| `packages/ui/src/brain/data.ts` | Column store, paging, live events |
| `packages/ui/src/brain/renderer.ts` | WebGL2 only |
| `packages/ui/src/brain/labels.ts`, `growth.ts` | Names beside dots; history bar |
| `packages/ui/src/views/brain.ts`, `catchup.ts` | The screen and the panel |
| `packages/ui/test/browser/` | Headless browser driver and the real-window test |

---

### Task 1: Compact brain data (protocol 1.4.0)

**Files:** Modify `packages/protocol/src/{constants,methods}.ts`, `packages/service/src/{handlers.ts,graph/graph.ts}`, `packages/client-ts/src/apis.ts`, `packages/ui/src/bridge.ts`, `README.md` (protocol badge). Create `packages/service/src/brain/brain.ts`. Test `packages/service/test/brain.test.ts`.

**Interfaces — produces:**

```ts
// constants.ts
export const BRAIN_FLAGS = { proven: 1, trusted: 2 } as const;
// methods (all scope 'user')
'brain.page':  { after?: int ≥ 0, limit: 1..10000, statuses?: Status[], ids?: Id[] (1..200) }
  → { kinds: string[], statuses: string[],
      columns: { seq: int[], id: string[], kind: int[], status: int[], flags: int[],
                 createdAt: int[], lastUsedAt: (int|null)[], recallCount: int[] },
      next: int | null, total: int }
'brain.titles': { ids: Id[] (1..200) } → { items: { id, title }[] }
'brain.connections': { ids: Id[] (1..50), limit: 1..1000 }
  → { links: { id, from, to, type }[], associations: { a, b, strength }[], total: int }
'brain.match': { filters: GraphFilters } → { seqs: int[], total: int }
// client-ts userApi and ui api
brainPage, brainTitles, brainConnections, brainMatch
```

Rules: ordered by `seq`; `after` is exclusive; `next` is the last `seq` when more rows follow, otherwise null. `statuses` defaults to active and proposed. `ids` ignores `after` and `statuses`, so a memory that became archived is reported as such. `total` counts rows matching `statuses`. Times are `Math.floor(ms / 1000)`. `connections` returns links first (contradictions, then newest), then associations by strength, cut at `limit` together; `total` is the uncut count. Only connections whose two ends are active or proposed count.

- [ ] **Step 1: Write failing tests** in `brain.test.ts` (use `vaultCtx`, `writeMemory`, and the `seed` pattern of `graph.test.ts`):
  - `'pages cover every memory once, in order'`: 25 memories, limit 10 → page sizes `[10, 10, 5]`, ids equal insertion order, last `next` is `null`, `total` 25.
  - `'a memory written or deleted between pages neither repeats nor hides another'`: read page 1 of 3, delete one row from page 1 and one from page 3, write a new one, finish → no id twice, the new id present, the page-3 deletion absent.
  - `'columns carry kind, status, flags and seconds'`: a proven trusted lesson has `flags` 3 (set `lesson_state.proven = 1`); an untrusted never-used memory has 0; `kinds[columns.kind[i]]` is `'lesson'`; `createdAt[i] === Math.floor(Date.parse(m.createdAt) / 1000)`.
  - `'archived memories come only when asked for, or by id'`.
  - `'titles skip ids that are gone'`.
  - `'connections list links and associations touching the ids, strongest first, with the uncut total'`: limit 2 of 5 → 2 rows and `total` 5; a link to an archived memory is left out.
  - `'match uses the same filters as the graph'`: `{ kinds: ['skill'], search: 'zebra' }` gives the seqs that `graphSnapshot` full mode gives ids for.
  - `'50,000 memories page out without holding up recall'`: 5 pages of 10,000; each call < 300 ms; the JSON of all pages < 5 MB.
- [ ] **Step 2: Run** `npx vitest run packages/service/test/brain.test.ts`. Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement.** Schemas as above; add the four names to `READ_METHODS`; set `PROTOCOL_VERSION = '1.4.0'`; `brain.ts` exports `brainPage`, `brainTitles`, `brainConnections`, `brainMatch` (each `(ctx, p)`) and `brainHandlers(): Handlers`; register it in `handlers.ts`. Query one row past `limit` to find `next`.
- [ ] **Step 4:** Update the README protocol badge to 1.4.0; run `npm run schema && npm run docs`.
- [ ] **Step 5: Run** `npm run typecheck` and the service, protocol and client tests. Expected: all pass. A test that pins `1.3.0` is updated to `PROTOCOL_VERSION`.
- [ ] **Step 6: Commit** `feat: compact brain data (protocol 1.4.0)`.

### Task 2: Catch up in the service

**Files:** Modify `packages/protocol/src/methods.ts`, `packages/service/src/handlers.ts`, `packages/client-ts/src/apis.ts`, `packages/ui/src/bridge.ts`. Create `packages/service/src/catchup/catchup.ts`. Test `packages/service/test/catchup.test.ts`.

**Interfaces — consumes:** `readMeta`/`writeMeta` from `store/db.ts`, the `events` and `sweeps` tables. **Produces:**

```ts
'catchup.get': { since?: Iso } → { since: Iso, until: Iso, sections: {
    id: string, total: int,
    items: { type: string, at: Iso, memoryIds: Id[] (≤50), count: int, undo?: { sweepId: Id } }[] (≤50) }[] }
'catchup.seen': { until: Iso } → { ok: true }
// client-ts and ui: catchUp, catchUpSeen
```

`id` and `type` are open strings in the schema, so a later section needs no protocol change. Section ids now, in this order, left out when empty:

| Section | Item `type` | Source |
|---|---|---|
| `needs_you` | `rule_proposed` | Rules with status proposed, whatever their age |
| `learned` | `written` | `written` events for lesson, knowledge, skill and episode, where the memory still exists and is active; one item each |
| `learned` | `lesson_promoted`, `lesson_demoted` | Those events |
| `used` | `recalls` | One item: `count` = number of recalls (live events plus the counts of compacted days), `memoryIds` = the 50 recalled most |
| `tidied` | `archived`, `deleted` | `swept` events: `count` from the sweep; `memoryIds` only for archive; `undo` only while a memory of that sweep is still archived |

`total` is the uncut number of items, except for `used`, where it is the number of recalls. Newest first. The window is `(since, until]`; `until` is now. Without `since`: meta key `catchup_seen_at`, or 7 days ago when that is missing or in the future. `seen` stores `min(until, now)` and only when later than what is stored.

- [ ] **Step 1: Write failing tests** in `catchup.test.ts`, with `ctx.now` fixed as in `spread.test.ts`:
  - `'a vault never looked at covers the last 7 days'` → `since` is exactly now minus 7 days.
  - `'proposed rules need you even when they are old'`.
  - `'learned lists new memories and lesson changes, not deleted ones'`.
  - `'used counts live and compacted recalls'`: compact one day with `compactRecalls`, add 2 live recalls → the count is their sum.
  - `'an archive sweep can be undone from its item, and then no longer offers undo'`: feed `undo.sweepId` to `undoSweep`.
  - `'a deletion sweep has a count, no ids and no undo'`.
  - `'60 lessons give 50 items and a total of 60'`.
  - `'seen never moves back or past now'`: after `seen(now + 1 day)`, `get().since === now`; after `seen(now − 1 day)` it is unchanged.
  - `'a stored time in the future falls back to 7 days'`: write the meta value directly.
  - `'a read-only vault answers get and refuses seen'`: through `createDispatcher` → `VAULT_READ_ONLY`.
- [ ] **Step 2: Run** the file. Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement** `catchUp(ctx, p)`, `catchUpSeen(ctx, p)` and `catchUpHandlers()`; `catchup.get` joins `READ_METHODS`. Regenerate schema and docs.
- [ ] **Step 4: Run** typecheck, service, protocol and client tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: catch up since the last look`.

### Task 3: Place, camera and picking

**Files:** Create `packages/ui/src/brain/{kinds,layout,camera,pick}.ts`. Test `packages/ui/test/brain.{layout,camera,pick}.test.ts` (no DOM).

**Interfaces — produces:**

```ts
// kinds.ts
export const KIND_META: Record<Kind, { label: string; dark: string; light: string; region: [number, number, number] }>;
// layout.ts
export type Shape = 'brain' | 'galaxy';
export function position(id: string, kind: Kind, shape: Shape): [number, number, number];
export function outline(): Float32Array;            // line segments x,y,z on the surface, for small vaults
// camera.ts
export interface Camera { yaw: number; pitch: number; x: number; y: number; zoom: number }
export interface Size { w: number; h: number }
export const HOME: Camera; export const MAX_ZOOM = 80; export const DISTANCE = 4.05;
export function project(c: Camera, s: Size, x: number, y: number, z: number, out: Float32Array): void; // px, py, depth
export function zoomAt(c: Camera, s: Size, factor: number, px: number, py: number): Camera;
export function turn(c: Camera, s: Size, dx: number, dy: number, pivot?: [number, number, number]): Camera;
export function pan(c: Camera, s: Size, dx: number, dy: number): Camera;
export function flyTo(c: Camera, s: Size, p: [number, number, number], zoom: number): Camera;
export function ease(from: Camera, to: Camera, dt: number): Camera;
// pick.ts
export interface Dots { count: number; pos: Float32Array; shown: Uint8Array; recalls: Uint32Array }
export function pick(d: Dots, c: Camera, s: Size, px: number, py: number): number[];  // [] | [one] | a crowd, most used first
export function inView(d: Dots, c: Camera, s: Size, max: number): { items: number[]; total: number }; // most used first
export function pivotAt(d: Dots, c: Camera, s: Size): number;   // the dot nearest the middle, or -1
```

Layout: hash the id to a 32-bit seed (FNV-1a), run mulberry32, draw candidates with the prototype's `brainPoint`, and accept each with probability `max(.02, exp(-d²/.45))`, where `d` is the distance to the kind's `region` (mirrored in x for the nearer half). After 48 candidates keep the closest. Region centres and labels are the prototype's `KINDS` rows. The galaxy is the prototype's formula with the same generator. Picking follows `pile` and `aim`: 14 px radius, a single dot when the next is over 5 px further, otherwise the crowd within 5 px of the nearest; the far side cannot be picked from 3.5×.

- [ ] **Step 1: Write failing tests:**
  - layout: `'a place depends on id and kind only'` (same input twice is equal; another id or kind differs); `'every dot lies within the shape'` (5,000 ids: all finite, length < 1.6); `'kinds gather in their regions'` (mean z of 500 rules > 0.3, of 500 sources < −0.3; mean y of 500 skills < −0.2); `'50,000 places are computed in under 1.5 s'` (title contains `50,000`, so it runs alone).
  - camera: `'zooming keeps the point under the pointer'` (project a point, `zoomAt` its pixel by 4 → moves < 0.5 px); `'zoom stays between 1 and 80, and 1 is centred'`; `'turning keeps the pivot in place'` (< 1 px at 20× for a pivot on the near side); `'flyTo centres the memory on the near side'` (within 2 px of the middle, depth > 0).
  - pick: `'one dot, a crowd or nothing'`; `'hidden dots cannot be picked'`; `'the far side cannot be picked when zoomed in'`; `'at 40x every sampled dot in view is picked alone (50,000)'`: seeded ids with `KINDS[i % 9]`, 100 samples, each brought to the middle with `flyTo(…, 40)` and then picked at its projected pixel → exactly `[i]` for all 100.
- [ ] **Step 2: Run** `npx vitest run packages/ui/test/brain.`. Expected: FAIL, modules missing.
- [ ] **Step 3: Implement** the four modules. `project` allocates nothing.
- [ ] **Step 4: Run** again. Expected: PASS. If the 40× test finds true overlaps, raise the jitter in `layout.ts`; do not loosen the test.
- [ ] **Step 5: Commit** `feat(ui): place, camera and picking for the brain`.

### Task 4: Loading and live changes

**Files:** Create `packages/ui/src/brain/data.ts`. Test `packages/ui/test/brain.data.test.ts` (jsdom, `mockBridge`).

**Interfaces — consumes:** Task 1's `api.brainPage`/`brainTitles`, `api.listEvents`, `position`. **Produces:**

```ts
export interface BrainData extends Dots {
  total: number; loaded: boolean; error: unknown | null;
  ids: string[]; index: Map<string, number>; bySeq: Map<number, number>;
  kind: Uint8Array; status: Uint8Array; flags: Uint8Array;
  created: Float64Array; lastUsed: Float64Array;      // seconds; lastUsed 0 = never
  posB: Float32Array;                                 // galaxy
  title(id: string): string | undefined;
}
export type Change = { type: 'page' | 'loaded' | 'error' | 'changed' | 'reloaded' } | { type: 'recalled'; ids: string[] };
export interface BrainSource {
  data: BrainData;
  load(statuses?: Status[]): Promise<void>; retry(): Promise<void>;
  titles(ids: string[]): Promise<void>;               // batches of 200, cached, asks once per id
  watch(): void; stop(): void;
  on(fn: (c: Change) => void): () => void;
}
export function createBrainSource(): BrainSource;
```

Before the first page, `load` reads the newest event as the live starting point. Arrays grow by doubling. Watching polls `events.list({ from: lastAt, limit: 1000 })` every 2 s, only while `document.visibilityState === 'visible'`, and at once when it becomes visible; events with an id not greater than the last one seen are skipped. Next poll starts only after the last has answered. Handling: `recalled` → bump `recallCount` and `lastUsed`, emit `recalled`; `deleted` → `shown = 0`; `written`, `revised`, `archived`, `rule_approved`, `rule_rejected`, `lesson_promoted`, `lesson_demoted` → `brain.page({ ids })` in batches of 200, then `changed`; `swept`, `restored`, `imported`, or a non-null `nextCursor` → full reload. A slot is never reused, so an index stays valid until `reloaded`.

- [ ] **Step 1: Write failing tests** (fake timers):
  - `'pages arrive in order and the first is usable at once'`: 3 pages → events `page, page, page, loaded`, and `count` is right after the first.
  - `'a memory written while loading appears once'`: it is both in the last page and in the events.
  - `'a failed page keeps what is loaded, and retry goes on from there'`: the second call's `after` equals the last good `next`; `loaded` is false until then.
  - `'a recall reports its memories and raises their count'`.
  - `'a deleted memory disappears and others keep their index and place'`.
  - `'a restored backup reloads everything'`.
  - `'more than 1,000 waiting events reload instead'`.
  - `'nothing is polled while the page is hidden'`.
  - `'after stop, a late answer changes nothing and no timer is left'`: `vi.getTimerCount() === 0` and no further event.
  - `'titles are asked for once'`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** A generation number, raised by `load` and `stop`, discards late answers.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): load the brain in pages and follow live changes`.

### Task 5: Renderer and a real-browser harness

**Files:** Create `packages/ui/src/brain/renderer.ts`, `packages/ui/test/browser/driver.ts`, `packages/ui/test/browser/window.test.ts`, `packages/ui/test/brain.quality.test.ts`. Modify `vitest.config.ts` only if its include pattern misses the new folder.

**Interfaces — produces:**

```ts
// renderer.ts
export interface Scene {
  camera: Camera; morph: number; now: number;         // now: seconds, dots created later are not drawn
  theme: 'dark' | 'light'; reducedMotion: boolean; outline: number;  // 0..1
  dotScale: number;                                   // 1.8 in small vaults, else 1
}
export type Line = { from: number; to: number; dashed: boolean; strength: number; danger: boolean };
export interface Renderer {
  setDots(d: BrainData): void; updateDots(d: BrainData, indexes: number[]): void;
  setDim(dim: Uint8Array): void; setLines(lines: Line[]): void; flash(indexes: number[], at: number): void;
  draw(s: Scene, size: Size, at: number): void; busy(at: number): boolean;   // true while a flash still fades
  dispose(): void;
}
export function createRenderer(canvas: HTMLCanvasElement, onLost: (fatal: boolean) => void): Renderer | null; // null without WebGL2
export interface Quality { scale: 1 | 0.75 | 0.5; glow: boolean }
export function nextQuality(q: Quality, slowForMs: number): Quality;
// driver.ts
export function findBrowser(): string | null;         // HYPERSYNAPSE_BROWSER, then the usual Edge and Chrome paths
export interface Page { eval<T>(js: string): Promise<T>; mouse(type, x, y, opts?): Promise<void>; key(key: string): Promise<void>;
  wheel(x, y, dy): Promise<void>; media(f: { theme?; reducedMotion? }): Promise<void>; size(w, h): Promise<void>;
  screenshot(file: string): Promise<void>; errors: string[]; close(): Promise<void> }
export function openWindow(opts: { dist: string; call(method: string, params: unknown): Promise<unknown>; flags?: string[]; before?: string }): Promise<Page>;
```

Renderer rules: port shaders `P` and `Q`; add to the point shader a **ring** (proven) and a **hollow** centre (proposed) from a per-dot flag; dashes come from the line's own 0..1 coordinate. Dark blends `ONE, ONE`; light blends `ONE, ONE_MINUS_SRC_ALPHA` with the `light` colours and no glow. Context lost: prevent default, rebuild once restored, and call `onLost(true)` on the second failure. `nextQuality`: under 2,000 ms unchanged; then scale 0.75, 0.5, then no glow.

Driver rules: serve `dist` over `http://127.0.0.1` on a free port with the page **unchanged, CSP included**. The bridge uses `Runtime.addBinding` and `Page.addScriptToEvaluateOnNewDocument`, and answers through `Runtime.evaluate`, so it needs no network permission in the page. Browser flags: `--headless=new --enable-unsafe-swiftshader --remote-debugging-port=0` (read the port from `DevToolsActivePort`); profile in `freshDir('browser')`; `close()` ends only the process it started. `errors` collects exceptions, console errors and CSP reports.

- [ ] **Step 1: Write failing tests.** `brain.quality.test.ts`: the four steps above, and the last step stays put. `window.test.ts`: builds the UI once with Vite into `freshDir('ui')`, backs `call` with `createDispatcher` over a real vault of 40 seeded memories, and skips the suite with a printed reason when `findBrowser()` is null. First case, `'the built window opens under its own CSP with no errors'`: the vault's app name is shown and `errors` is `[]`.
- [ ] **Step 2: Run** both. Expected: quality FAILS (no module); window FAILS (no driver).
- [ ] **Step 3: Implement** the driver, then the renderer.
- [ ] **Step 4: Add and pass** `'the renderer draws dots'`: a small test page in `test/browser/`, built by the same Vite run, draws 500 dots in each theme; `readPixels` finds over 200 pixels that differ from the background; `WEBGL_lose_context` lose and restore draws again.
- [ ] **Step 5: Run** `npx vitest run packages/ui`. Expected: PASS, with the browser suite not skipped on this PC.
- [ ] **Step 6: Commit** `feat(ui): brain renderer, tested in a real browser`.

### Task 6: The brain screen

**Files:** Create `packages/ui/src/views/brain.ts`, `packages/ui/src/brain/{labels,growth}.ts`. Modify `packages/ui/src/styles.css`. Test `packages/ui/test/brain.view.test.ts` (jsdom, renderer mocked to a recorder), and extend `window.test.ts`.

**Interfaces — consumes:** Tasks 3 to 5. **Produces:**

```ts
export interface BrainView {
  element: HTMLElement;
  select(id: string | null): void; highlight(ids: string[]): void; flyTo(ids: string[]): void;
  setFilters(f: GraphFilters | null): Promise<void>; isolate(kind: Kind | null): void;
  source: BrainSource; dispose(): void;
}
export interface BrainOptions {
  onOpen(id: string): void; onCrowd(ids: string[], zoomIn: () => void): void; onClear(): void;
  onUnavailable(reason: string): void;                 // no WebGL2, or lost twice
}
export function createBrainView(o: BrainOptions): BrainView;
// growth.ts
export function histogram(created: Float64Array, shown: Uint8Array, count: number, nowS: number, bins: number): { from: number; to: number; bins: number[] };
```

Behaviour the tests pin:
- Drag turns, right-drag or Shift-drag pans, the wheel zooms at the pointer, a double click zooms 3×. A press that moved less than 5 px is a click.
- Keys on the canvas (`role="application"`, label "Memory brain, N memories"): arrows turn, `+`/`-` zoom, `Home` resets, `Enter` focuses the in-view list, `Escape` calls `onClear`.
- The in-view list (`role="listbox"`, up to 200, most used first) is refreshed at most every 500 ms and only when the camera has settled. Choosing an entry equals clicking the dot.
- Selecting dims everything but the memory and its neighbours, and draws up to 200 lines from `brain.connections`; the caption reads `Showing 200 of 640 connections` when cut.
- The tooltip names the title and kind, or `7 memories here`. Titles are cut at 80 characters by CSS, with `dir="auto"`.
- Frames run only while the camera eases, a shape morphs, a flash fades, growth plays or the first drift goes on. Once settled, the canvas gets `data-camera="yaw,pitch,x,y,zoom"`, which the browser test uses to find dots.
- Drift stops for good at the first pointer, key or wheel action. Reduced motion: no drift, `ease` jumps, a recall is a steady highlight for 3 s, and growth steps by month.
- 0 memories: `No memories yet. They appear here as your app saves them.` and a New memory button. 1 to 300: outline shown, dots 1.8× larger, names at 1× while they fit. Above 300: no outline.
- Growth runs from the oldest creation to now over 14 s; a creation time later than now counts as now. Under it: `1,204 memories`, or `Loading 20,000 of 50,000`, or an error with Retry.
- The legend button opens a list explaining colour, size, brightness, ring, hollow and flash.
- `dispose` stops the source, the frame loop, observers and listeners, and disposes the renderer.

- [ ] **Step 1: Write failing jsdom tests**, one per bullet above that jsdom can show, plus `'markup in a title stays text'` (title `<img src=x onerror=alert(1)>` → no `img` in the view), `'a view disposed while loading paints nothing later'`, and `'a memory dated next year counts as now in the histogram'`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** the view, labels (the prototype's collision rule, at most 24 names) and growth. Styles use the existing tokens.
- [ ] **Step 4: Run** again. Expected: PASS. The browser cases for this screen come in Task 8, once the window opens on it.
- [ ] **Step 5: Commit** `feat(ui): the brain screen`.

### Task 7: The Catch up panel

**Files:** Create `packages/ui/src/views/catchup.ts`. Modify `packages/ui/src/styles.css`. Test `packages/ui/test/catchup.test.ts`.

**Interfaces — consumes:** Task 2's methods, `api.brainTitles`, `api.undoSweep`, `api.approveRule`, `api.rejectRule`. **Produces:**

```ts
export interface CatchUpOptions {
  onOpen(id: string): void; onHighlight(ids: string[]): void; onFly(ids: string[]): void;
  onChanged(): void; onCount(needsYou: number): void; readOnly: boolean;
  kindOf(id: string): Kind | undefined;                // from the brain data
}
export interface CatchUp { element: HTMLElement; refresh(): Promise<void>; shown(): void; leave(): void; dispose(): void }
export function createCatchUp(o: CatchUpOptions): CatchUp;
export function sentence(item: Item, title: (id: string) => string | undefined, kindOf: (id: string) => Kind | undefined): string;
```

Exact wording: headings `Needs you`, `Learned`, `Used`, `Tidied`; top line `Since Tuesday 18:40` (weekday within 7 days, otherwise the date); nothing new → `Nothing new since Tuesday 18:40.`

| Item type | Sentence |
|---|---|
| `rule_proposed` | `Proposed rule: “{title}”` with Approve and Reject |
| `written` | `New {kind}: “{title}”` |
| `lesson_promoted` | `Proved itself: “{title}”` |
| `lesson_demoted` | `No longer a proven lesson: “{title}”` |
| `recalls` | `52 recalls. Used most:` followed by the first 5 titles |
| `archived` | `Archived 30 unused memories` with Undo when offered |
| `deleted` | `Deleted 4 long-unused memories` |

`written` takes its kind from `kindOf`; when unknown the word is `memory`. An unknown section id, or an unknown item type, is skipped. A section with more items than sent ends with `and 10 more`. The range choice is `Since last time`, `24 hours`, `7 days`, `30 days`; only the first one records "seen". `Done` calls `catchup.seen({ until })` with the shown `until`; `leave()` does the same after at least 5 s visible. When read-only, `seen` is never called, the time is kept in memory, and action buttons are disabled with the title `This vault is read-only`. Hover and focus call `onHighlight`; click calls `onFly`, plus `onOpen` when the item has one memory.

- [ ] **Step 1: Write failing tests:** every sentence in the table (with 1 and with many); `'sections and types it does not know are ignored'` (a `reflected` section renders nothing and throws nothing); `'approving a rule removes it and lowers the count'`; `'undo calls the sweep and refreshes'`; `'a failed action shows the error beside its item and keeps the item'`; `'leaving after 4.9 s records nothing, after 5 s records the shown time'`; `'a 7-day look never records'`; `'read-only disables actions and records nothing'`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** The badge number is the `needs_you` total.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): catch up panel`.

### Task 8: The window opens on the brain

**Files:** Modify `packages/ui/src/{main.ts,styles.css}`, `packages/ui/package.json`, `package-lock.json`, `packages/ui/test/browser/window.test.ts`. Delete `packages/ui/src/views/graph.ts`, `packages/ui/src/cytoscape-fcose.d.ts`, `packages/ui/test/graph.{test,mount.test,seeded.test}.ts`. Test `packages/ui/test/shell.test.ts`.

**Interfaces — consumes:** `createBrainView`, `createCatchUp`. **Produces:** `boot()` unchanged in name. Protocol below 1.4 in `hello` means an older service.

Shell: the top bar holds the vault name, the views (Brain, Memories, Timeline, Rules, Settings), search, New memory, and `Catch up` with a count badge. Left: kinds with counts (a click isolates, `aria-pressed`) and the filters. Right: Catch up, a crowd list or the memory detail with `Back`. The footer holds growth and shows only with the brain. The top search and the filter panel's search are the same value. In the brain, a search dims the rest and lists up to 200 hits on the right, most used first. The brain view is kept alive while other views are open, with frames and polling stopped.

- [ ] **Step 1: Write failing tests** in `shell.test.ts` (jsdom, renderer mocked):
  - `'opens on the brain with catch up beside it'`.
  - `'an older service shows the list and says so'`: `hello` gives `1.3.0` → Memories view, the text `This app's HyperSynapse is too old for the brain view. Update the app to see it.`, and no `brain.*` or `catchup.*` call.
  - `'without WebGL2 the list takes the centre and catch up still works'`: text `The brain needs WebGL2, which is not available here. Showing the list instead.`
  - `'leaving the brain stops polling, coming back resumes it'`.
  - `'an answer for a view that was left is dropped'`.
  - `'search is shared between the top bar and the filters'`.
  - `'clicking a crowd lists its memories with Zoom in here'`.
  - `'undoing a sweep reloads the brain'`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** the shell. Below 900 px the side panels are drawers with a button each, closed by `Escape` with focus returned; Catch up starts open.
- [ ] **Step 4: Remove the old graph:** delete the files listed, then `npm uninstall -w @hypersynapse/ui cytoscape cytoscape-fcose`. `grep -rn cytoscape packages --include=*.ts --include=package.json` prints nothing.
- [ ] **Step 5: Extend `window.test.ts`** and make it pass:
  - `'clicking a dot opens that memory'`: search for a chosen title and choose the hit, wait for `data-camera`, compute the pixel with `project`, press `Escape`, click the pixel → the detail heading is that title.
  - `'the keyboard alone opens a memory'`: Tab to the canvas, `Enter`, arrow down, `Enter`.
  - `'a recall lights up within 3 s'`: a recall through the dispatcher changes pixels around that dot.
  - `'light theme and reduced motion draw, and nothing moves when idle'`: under reduced motion two screenshots 1 s apart are identical.
  - `'without WebGL the list appears'`: flags `--disable-gpu --disable-software-rasterizer --disable-3d-apis`.
  - `'a 700 px wide window has no sideways scroll'`.
  - `errors` is `[]` after every case.
- [ ] **Step 6: Run** `npm run typecheck`, `npm run build:ui` and `npx vitest run packages/ui`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(ui): the window opens on the brain; the old graph is gone`.

### Task 9: At full size, and the documents

**Files:** Modify `packages/ui/test/browser/window.test.ts`, `README.md`, `docs/integration.md`. Create `docs/images/brain.jpg` (demo data only).

- [ ] **Step 1: Add** `'50,000 memories show first dots within 1 s and all within 4 s'`, counted from the brain view's first request to first pixels and to `loaded`. It asserts these limits only with a real GPU (the renderer string has no `SwiftShader`); otherwise it prints the times. It then clicks 20 sampled dots at 40× and expects the right memory each time.
  Add `'100,000 memories still load completely and stay usable'`: `loaded` is reached, `count` is 100,000, a sampled dot opens at 40×, `errors` is `[]`. It prints its times and has no speed target.
- [ ] **Step 2: Run it** by itself. Expected: PASS. If loading is too slow, move placement into slices of 2,000 per frame before touching the limits.
- [ ] **Step 3: Documents.** README: the brain window in the feature list, with the screenshot, and any mention of the old graph corrected. `docs/integration.md`: a host needs service protocol 1.4 for the brain, the page needs WebGL2, `vaultCall` must pass the six new methods to `userApi`, and the CSP is unchanged.
- [ ] **Step 4: Full checks:** typecheck; service, client + protocol and UI suites in parallel; then the `50,000` tests alone; the service suite once more with `HYPERSYNAPSE_TEST_KEY=1`; `npm run build:client`, `build:ui`, `build:service`; the packaged-service smoke test. Expected: all pass, and skips only where a tool is missing, each named in the report.
- [ ] **Step 5: Look at it.** Screenshots of the built window at 20, 1,200 and 50,000 memories, dark and light, desktop and 700 px. Compare them with the prototype and fix what differs without reason.
- [ ] **Step 6: Commit** `test: the brain at 50,000 memories; docs`.

## After the last task

- Update the knowledge graph outside the repo (`GRAPHIFY_OUT='<scratch>\hypersynapse-graph\graphify-out'`).
- The owner looks at it on the real PC before any release. A weaker machine stays untested, and the report says so.
