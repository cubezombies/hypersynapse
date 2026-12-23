import type { GraphFilters } from '@hypersynapse/protocol';
import { BRAIN_FLAGS, type Kind } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { el, button, alertBox } from '../text.js';
import { HOME, project, zoomAt, turn, pan, flyTo, ease, settled, type Camera, type Size } from '../brain/camera.js';
import { createBrainSource, type BrainSource } from '../brain/data.js';
import { createGrowth } from '../brain/growth.js';
import { KIND_META, KIND_WORD } from '../brain/kinds.js';
import { createLabels, type Label } from '../brain/labels.js';
import type { Shape } from '../brain/layout.js';
import { pick, inView, pivotAt, type Dots } from '../brain/pick.js';
import { createRenderer, nextQuality, DIM, type Line, type Quality } from '../brain/renderer.js';

export interface BrainView {
  element: HTMLElement;
  source: BrainSource;
  /** Show one memory with its connections, or none. */
  select(id: string | null): void;
  /** Bring these forward and dim the rest; an empty list ends it. */
  highlight(ids: string[]): void;
  flyTo(ids: string[]): void;
  setFilters(f: GraphFilters | null): Promise<void>;
  isolate(kind: Kind | null): void;
  /** What the filters keep, best match first when searching; null without filters. */
  matches(max: number): { ids: string[]; total: number } | null;
  /** Stop drawing while another view is open. The data still follows the vault, for the counts around it. */
  pause(): void;
  resume(): void;
  dispose(): void;
}
export interface BrainOptions {
  onOpen(id: string): void;
  onCrowd(ids: string[], zoomIn: () => void): void;
  onClear(): void;
  /** No WebGL2, or the graphics context was lost twice. */
  onUnavailable(reason: string): void;
  onCompose(): void;
  /** The memories known to the view changed: counts may need a new look. */
  onData?(): void;
}

const SMALL = 300;
const LINES = 200;
const NAMES_FROM = 5;
const NAMES = 24;
/** With this many dots in view or fewer, single dots can be clicked, so names keep off them. */
const APART = 600;
const LISTED = 200;
const MARKED = 8;
const CLICK_PX = 5;
const DRIFT_MS = 30_000;
const SLOW_FRAME_MS = 40;
/** Longer than any frame takes: the window was minimised or covered meanwhile. */
const AWAY_MS = 1000;
const LIST_MS = 500;
const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'memory' : 'memories'}`;
const media = (q: string): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia(q) : null);

export function createBrainView(o: BrainOptions): BrainView {
  const source = createBrainSource();
  const canvas = el('canvas', { class: 'brain-canvas', role: 'application', tabindex: 0, 'aria-label': 'Memory brain', 'aria-describedby': 'brain-keys' });
  const tip = el('div', { class: 'brain-tip', 'aria-hidden': 'true', hidden: true });
  const caption = el('p', { class: 'brain-caption', role: 'status' });
  const status = el('div', { class: 'brain-status', role: 'status' });
  const empty = el('div', { class: 'brain-empty', hidden: true },
    el('p', {}, 'No memories yet. They appear here as your app saves them.'), button('New memory', () => o.onCompose(), 'primary'));
  const list = el('ul', { class: 'brain-list', role: 'listbox', tabindex: 0, 'aria-label': 'Memories in view, most used first' });
  const zoomText = el('span', { class: 'brain-zoom' }, '1×');
  const labels = createLabels((i) => choose(i));
  const growth = createGrowth(() => { mask(); request(); });
  const legend = legendList();
  const legendButton = button('Legend', () => {
    legend.hidden = !legend.hidden;
    legendButton.setAttribute('aria-expanded', String(!legend.hidden));
  });
  legendButton.setAttribute('aria-expanded', 'false');
  const shapeButton = button('Galaxy', () => {
    shape = shape === 'brain' ? 'galaxy' : 'brain';
    shapeButton.textContent = shape === 'brain' ? 'Galaxy' : 'Brain';
    // A galaxy is flat: look at it from above, not at its edge.
    goal = { ...goal, x: 0, y: 0, zoom: 1, pitch: shape === 'brain' ? HOME.pitch : 0.6 };
    touched();
  });
  const tool = (label: string, sign: string, act: () => void) => { const b = button(sign, act, 'brain-tool'); b.setAttribute('aria-label', label); b.title = label; return b; };
  const middle = (f: number) => () => { goal = zoomAt(goal, size, f, size.w / 2, size.h / 2); touched(); };
  const stage = el('div', { class: 'brain-stage' }, canvas, labels.element, tip, caption, empty,
    el('div', { class: 'brain-tools' }, legendButton, shapeButton, tool('Zoom out', '−', middle(1 / 1.8)), zoomText, tool('Zoom in', '+', middle(1.8)), tool('Whole brain', '⌂', home)),
    legend, list, el('p', { id: 'brain-keys', class: 'sr-only' }, 'Arrow keys turn, plus and minus zoom, Home shows the whole brain, Enter goes to the list of memories in view, Escape goes back.'));
  const element = el('section', { class: 'brain', 'aria-label': 'Memory brain' }, stage, el('footer', { class: 'brain-foot' }, growth.element, status));

  const still = media('(prefers-reduced-motion: reduce)');
  const pale = media('(prefers-color-scheme: light)');
  const reduced = () => still?.matches ?? false;
  let size: Size = { w: 1, h: 1 };
  let camera: Camera = HOME;
  let goal: Camera = HOME;
  let shape: Shape = 'brain';
  let morph = 0;
  let quality: Quality = { scale: 1, glow: true };

  // What is in front: a filter and a chosen kind dim for good, a selection or a highlight on top of that.
  let matched: Set<number> | null = null;
  let filters: GraphFilters | null = null;
  let only: Kind | null = null;
  let selected: string | null = null;
  let front: Set<number> | null = null;
  let marked: number[] = [];
  /** The dots that can be picked now: in the vault, already made at the moment shown, and not filtered out. */
  let live = new Uint8Array(0);
  let asked = 0;

  let alive = true;
  let paused = false;
  let frame = 0;
  let lastFrame = 0;
  let slowFor = 0;
  let drift = !reduced();
  let driftUntil = performance.now() + DRIFT_MS;
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  let namesAt = 0;
  let near: number[] = [];
  let clear: number[] = [];
  let active = -1;
  let listed: string[] = []; // ids: indexes change when everything is read again
  let hover: { x: number; y: number } | null = null;

  const renderer = createRenderer(canvas, (fatal) => {
    if (fatal) o.onUnavailable('The graphics card stopped answering. Showing the list instead.');
    else request();
  });
  if (!renderer) queueMicrotask(() => { if (alive) o.onUnavailable('The brain needs WebGL2, which is not available here. Showing the list instead.'); });

  const nowS = () => Date.now() / 1000;
  const small = () => source.data.loaded && source.data.total <= SMALL;
  const dots = (): Dots => ({ count: source.data.count, pos: shape === 'brain' ? source.data.pos : source.data.posB, shown: live, recalls: source.data.recalls });
  const point = (i: number): [number, number, number] => { const p = dots().pos; return [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]; };
  const colour = (i: number) => KIND_META[source.data.kinds[source.data.kind[i]]][pale?.matches ? 'light' : 'dark'];

  /** Work out which dots are shown, faint or gone, and hand it to the renderer. */
  function mask(): void {
    const d = source.data;
    const dim = new Uint8Array(d.shown.length);
    live = new Uint8Array(d.shown.length);
    const kind = only ? d.kinds.indexOf(only) : -1;
    for (let i = 0; i < d.count; i += 1) {
      const here = d.shown[i] && (growth.now === Infinity || d.created[i] <= growth.now);
      const kept = (!matched || matched.has(i)) && (kind < 0 || d.kind[i] === kind);
      live[i] = here && kept ? 1 : 0;
      dim[i] = !d.shown[i] ? DIM.hidden : kept && (!front || front.has(i)) ? DIM.shown : DIM.faint;
    }
    renderer?.setDim(dim);
  }

  // ---- the picture ----
  function request(): void {
    if (!frame && alive && !paused && renderer) frame = requestAnimationFrame(tick);
  }
  function touched(): void {
    drift = false;
    request();
  }
  function home(): void {
    goal = { ...goal, x: 0, y: 0, zoom: 1 };
    touched();
  }

  function tick(at: number): void {
    frame = 0;
    if (!alive || paused || !renderer) return;
    const resumed = lastFrame === 0 || at - lastFrame > AWAY_MS;
    const elapsed = resumed ? 0 : at - lastFrame;
    const dt = Math.min(0.1, elapsed / 1000);
    lastFrame = at;
    slowFor = !resumed && elapsed > SLOW_FRAME_MS ? slowFor + elapsed : 0;
    const better = nextQuality(quality, slowFor);
    if (better !== quality) { quality = better; slowFor = 0; }

    if (drift && performance.now() > driftUntil) drift = false;
    if (drift && !drag) { goal = { ...goal, yaw: goal.yaw + dt * 0.05 }; camera = { ...camera, yaw: camera.yaw + dt * 0.05 }; }
    const target = shape === 'brain' ? 0 : 1;
    morph = reduced() ? target : target > morph ? Math.min(target, morph + dt / 1.6) : Math.max(target, morph - dt / 1.6);
    camera = reduced() || settled(camera, goal) ? goal : ease(camera, goal, dt);
    if (growth.step(dt, reduced())) mask();

    renderer.draw({ camera, morph, now: growth.now, span: growth.span, theme: pale?.matches ? 'light' : 'dark', reducedMotion: reduced(), outline: small() ? 1 : 0, dotScale: small() ? 1.8 : 1, quality }, size, at);
    zoomText.textContent = camera.zoom < 1.05 ? '1×' : `${camera.zoom.toFixed(camera.zoom < 10 ? 1 : 0)}×`;
    names(at);
    if (hover) showTip();

    const moving = drift || camera !== goal || morph !== target || growth.playing || renderer.busy(at);
    if (moving) { delete canvas.dataset.camera; request(); return; }
    lastFrame = 0;
    slowFor = 0;
    canvas.dataset.camera = [camera.yaw, camera.pitch, camera.x, camera.y, camera.zoom].join(',');
    listSoon();
  }

  /** Names beside dots: what is selected or highlighted, or else what is in view when there is room to read. */
  function names(at: number): void {
    const target = shape === 'brain' ? 0 : 1;
    if (morph !== target) { labels.set([]); return; }
    if (at - namesAt > 200 || camera === goal) {
      namesAt = at;
      const crowdFits = camera.zoom >= NAMES_FROM || (small() && !front);
      // With something chosen, only its own neighbours are named; the rest is background.
      const lit = front ? { ...dots(), shown: live.map((v, i) => (v && front!.has(i) ? 1 : 0)) } : dots();
      near = crowdFits ? inView(lit, camera, size, NAMES).items : [];
      const seen = near.length || marked.length ? inView(lit, camera, size, APART) : null;
      clear = seen && seen.total <= APART ? seen.items : [];
    }
    const wanted = [...new Set([...marked, ...near])].slice(0, NAMES);
    const missing = wanted.map((i) => source.data.ids[i]).filter((id) => source.data.title(id) === undefined);
    if (missing.length) void source.titles(missing).then(request, () => {});
    labels.set(wanted.flatMap((index): Label[] => { const title = source.data.title(source.data.ids[index]); return title === undefined ? [] : [{ index, title, colour: colour(index) }]; }));
    const out = new Float32Array(3);
    labels.place(size.w, size.h, (i) => {
      project(camera, size, ...point(i), out);
      const [x, y, z] = out;
      return { x, y, visible: live[i] === 1 && x >= 0 && x <= size.w && y >= 0 && y <= size.h && (camera.zoom < 3.5 || z > 0) };
    }, clear);
  }

  // ---- choosing ----
  const choose = (i: number) => o.onOpen(source.data.ids[i]);
  function hit(x: number, y: number): void {
    const found = pick(dots(), camera, size, x, y);
    if (found.length === 1) choose(found[0]);
    else if (found.length) {
      const ids = found.map((i) => source.data.ids[i]);
      highlight(ids);
      o.onCrowd(ids, () => { highlight([]); goal = zoomAt(goal, size, 4, x, y); touched(); });
    } else o.onClear();
  }

  function highlight(ids: string[]): void {
    asked += 1;
    selected = null;
    caption.textContent = '';
    renderer?.setLines([]);
    const found = ids.flatMap((id) => { const i = source.data.index.get(id); return i === undefined ? [] : [i]; });
    front = found.length ? new Set(found) : null;
    marked = found.slice(0, MARKED);
    mask();
    request();
  }

  function select(id: string | null): void {
    highlight(id ? [id] : []);
    if (!id) return;
    selected = id;
    const mine = asked;
    void api.brainConnections({ ids: [id], limit: 1000 }).then((c) => {
      if (mine !== asked || !alive) return;
      const at = (x: string) => source.data.index.get(x);
      const lines: Line[] = [];
      const add = (a: string, b: string, line: Omit<Line, 'from' | 'to'>) => { const from = at(a), to = at(b); if (from !== undefined && to !== undefined) lines.push({ from, to, ...line }); };
      for (const l of c.links) add(l.from, l.to, { dashed: false, strength: 1, danger: l.type === 'contradicts' });
      for (const t of c.associations) add(t.a, t.b, { dashed: true, strength: Math.max(0.15, t.strength), danger: false });
      const drawn = lines.slice(0, LINES);
      renderer?.setLines(drawn);
      caption.textContent = c.total > drawn.length ? `Showing ${drawn.length} of ${c.total.toLocaleString()} connections` : c.total ? `${c.total} ${c.total === 1 ? 'connection' : 'connections'}` : 'No connections yet';
      const self = at(id);
      const lit = new Set([...(self === undefined ? [] : [self]), ...drawn.flatMap((l) => [l.from, l.to])]);
      front = lit.size ? lit : null; // a memory the brain does not show dims nothing
      marked = [...lit].slice(0, MARKED);
      mask();
      request();
    }).catch(() => { if (mine === asked) caption.textContent = 'The connections could not be read.'; });
  }

  // ---- pointer, wheel and keys ----
  let drag: { x: number; y: number; moved: number; pivot: number; pans: boolean } | null = null;
  const local = (e: MouseEvent) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.addEventListener('pointerdown', (e) => {
    const p = local(e);
    drag = { ...p, moved: 0, pivot: goal.zoom > 1.2 ? pivotAt(dots(), camera, size) : -1, pans: e.button === 2 || e.shiftKey };
    canvas.setPointerCapture(e.pointerId);
    hover = null;
    tip.hidden = true;
    touched();
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = local(e);
    if (!drag) { hover = p; request(); return; }
    const dx = p.x - drag.x, dy = p.y - drag.y;
    drag = { ...drag, ...p, moved: drag.moved + Math.abs(dx) + Math.abs(dy) };
    if (drag.moved < CLICK_PX) return;
    if (drag.pans) goal = pan(goal, size, dx, dy);
    // Zoomed in, what is in the middle goes with the pointer while the rest turns around it.
    else goal = drag.pivot < 0 ? turn(goal, size, dx, dy) : pan(turn(goal, size, dx, dy, point(drag.pivot)), size, dx, dy);
    camera = goal;
    request();
  });
  canvas.addEventListener('pointerup', (e) => {
    const click = drag && drag.moved < CLICK_PX && !drag.pans;
    drag = null;
    if (click) { const p = local(e); hit(p.x, p.y); }
  });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('pointerleave', () => { hover = null; tip.hidden = true; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('dblclick', (e) => { const p = local(e); goal = zoomAt(goal, size, 3, p.x, p.y); touched(); });
  // Names lie over the picture: the wheel means the same there.
  for (const over of [canvas, labels.element]) over.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = local(e);
    goal = zoomAt(goal, size, Math.exp(-e.deltaY * 0.0022), p.x, p.y);
    touched();
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    const step = 20 * goal.zoom ** 0.85;
    const at: [number, number, number] | undefined = goal.zoom > 1.2 ? ((i) => (i < 0 ? undefined : point(i)))(pivotAt(dots(), camera, size)) : undefined;
    const keys: Record<string, () => void> = {
      ArrowLeft: () => { goal = turn(goal, size, -step, 0, at); }, ArrowRight: () => { goal = turn(goal, size, step, 0, at); },
      ArrowUp: () => { goal = turn(goal, size, 0, -step, at); }, ArrowDown: () => { goal = turn(goal, size, 0, step, at); },
      '+': middle(1.5), '=': middle(1.5), '-': middle(1 / 1.5), Home: home,
      Enter: () => { fillList(); list.focus(); }, Escape: () => o.onClear()
    };
    if (e.ctrlKey || e.metaKey || e.altKey || !keys[e.key]) return;
    e.preventDefault();
    keys[e.key]();
    touched();
  });

  function showTip(): void {
    const found = hover && !drag ? pick(dots(), camera, size, hover.x, hover.y) : [];
    canvas.classList.toggle('over', found.length > 0);
    tip.hidden = !found.length;
    if (!found.length || !hover) return;
    if (found.length > 1) tip.replaceChildren(el('b', {}, `${found.length} memories here`), el('span', { class: 'muted' }, 'Click to choose one, or scroll to zoom in'));
    else {
      const id = source.data.ids[found[0]];
      const title = source.data.title(id);
      if (title === undefined) void source.titles([id]).then(request, () => {});
      tip.replaceChildren(el('b', { dir: 'auto' }, title ?? '…'), el('span', { class: 'muted' }, KIND_WORD[source.data.kinds[source.data.kind[found[0]]]]));
    }
    tip.style.transform = `translate(${Math.round(Math.min(size.w - 280, hover.x + 14))}px, ${Math.round(Math.min(size.h - 60, hover.y + 14))}px)`;
  }

  // ---- the same memories as a list, for keyboards and screen readers ----
  function listSoon(): void {
    if (listTimer !== undefined) return;
    listTimer = setTimeout(() => { listTimer = undefined; if (document.activeElement !== list) fillList(); }, LIST_MS);
  }
  function fillList(): void {
    const seen = inView(dots(), camera, size, LISTED);
    const ids = listed = seen.items.map((i) => source.data.ids[i]);
    const words = seen.items.map((i) => KIND_WORD[source.data.kinds[source.data.kind[i]]] + (source.data.flags[i] & BRAIN_FLAGS.reflected ? ', from reflection' : ''));
    active = ids.length ? 0 : -1;
    const paint = () => {
      list.replaceChildren(...ids.map((id, n) => {
        const li = el('li', { role: 'option', id: `brain-option-${n}`, dir: 'auto', 'aria-selected': 'false' }, `${source.data.title(id) ?? '…'} (${words[n]})`);
        li.addEventListener('click', () => o.onOpen(id));
        return li;
      }));
      mark();
    };
    paint();
    if (ids.some((id) => source.data.title(id) === undefined)) void source.titles(ids).then(() => { if (alive && listed === ids) paint(); }, () => {});
  }
  function mark(): void {
    if (active < 0) { list.removeAttribute('aria-activedescendant'); return; }
    [...list.children].forEach((li, n) => li.setAttribute('aria-selected', String(n === active)));
    list.setAttribute('aria-activedescendant', `brain-option-${active}`);
    list.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }
  list.addEventListener('keydown', (e) => {
    const go = (n: number) => { active = Math.max(0, Math.min(listed.length - 1, n)); mark(); };
    const keys: Record<string, () => void> = {
      ArrowDown: () => go(active + 1), ArrowUp: () => go(active - 1), Home: () => go(0), End: () => go(listed.length - 1),
      Enter: () => { if (active >= 0) o.onOpen(listed[active]); }, ' ': () => { if (active >= 0) o.onOpen(listed[active]); }, Escape: () => canvas.focus()
    };
    if (!keys[e.key] || !listed.length && e.key !== 'Escape') return;
    e.preventDefault();
    keys[e.key]();
  });

  // ---- data ----
  function refreshStatus(): void {
    const d = source.data;
    empty.hidden = !(d.loaded && d.total === 0);
    canvas.setAttribute('aria-label', `Memory brain, ${count(d.total)}`);
    if (d.error) status.replaceChildren(alertBox(d.error), button('Retry', () => { status.replaceChildren('Loading…'); void source.retry(); }));
    else status.replaceChildren(d.loaded ? count(d.total) : d.count ? `Loading ${d.count.toLocaleString()} of ${d.total.toLocaleString()}` : 'Loading…');
    o.onData?.();
  }
  async function rematch(): Promise<void> {
    const f = filters;
    const mine = source.data;
    const plain = !f || !(f.kinds?.length || f.trust?.length || f.tags?.length || f.from || f.to || f.search);
    if (plain) { matched = null; return; }
    const { seqs } = await api.brainMatch({ filters: f });
    if (f !== filters || mine !== source.data) return;
    matched = new Set(seqs.flatMap((s) => { const i = source.data.bySeq.get(s); return i === undefined ? [] : [i]; }));
  }
  let matching: Promise<void> = Promise.resolve();
  const again = () => { matching = rematch().then(() => { if (alive) { mask(); request(); } }, () => {}); };
  /** Indexes mean other memories from here on: forget them all, and find what was chosen again by its id. */
  function renew(): void {
    const id = selected;
    near = [];
    clear = [];
    matched = null;
    highlight([]);
    if (id) select(id);
  }

  const off = source.on((c) => {
    if (c.type === 'cleared') {
      renderer?.setDots(source.data, nowS());
      renew();
    } else if (c.type === 'page') { renderer?.setDots(source.data, nowS()); mask(); refreshStatus(); }
    else if (c.type === 'loaded' || c.type === 'reloaded') {
      renderer?.setDots(source.data, nowS());
      if (c.type === 'reloaded') renew();
      else if (selected) select(selected);
      growth.update(source.data.created, source.data.shown, source.data.count);
      mask();
      again();
      refreshStatus();
    } else if (c.type === 'error') refreshStatus();
    else {
      const at = c.ids.flatMap((id) => { const i = source.data.index.get(id); return i === undefined ? [] : [i]; });
      renderer?.updateDots(source.data, at, nowS());
      if (c.type === 'recalled') renderer?.flash(at, performance.now());
      else {
        growth.update(source.data.created, source.data.shown, source.data.count);
        if (selected && c.ids.includes(selected)) select(selected);
        mask();
        again();
        refreshStatus();
      }
    }
    request();
  });

  const measure = () => {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (w && h) { size = { w, h }; request(); }
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  observer?.observe(stage);
  const repaint = () => request();
  still?.addEventListener('change', repaint);
  pale?.addEventListener('change', repaint);
  measure();
  queueMicrotask(measure);
  refreshStatus();
  void source.load();
  source.watch();

  return {
    element,
    source,
    select,
    highlight,
    flyTo(ids) {
      const found = ids.flatMap((id) => { const i = source.data.index.get(id); return i === undefined ? [] : [i]; });
      if (!found.length) return;
      goal = found.length === 1 ? flyTo(goal, size, point(found[0]), source.data.total > 5000 ? 12 : source.data.total > SMALL ? 3 : 2) : { ...goal, x: 0, y: 0, zoom: 1 };
      touched();
    },
    async setFilters(f) {
      const before = JSON.stringify(filters?.status ?? ['active', 'proposed']);
      filters = f;
      const next = f?.status ?? ['active', 'proposed'];
      if (JSON.stringify(next) !== before) { await source.load(next.length ? next : undefined); await matching; return; }
      await rematch();
      if (alive) { mask(); request(); }
    },
    isolate(kind) { only = kind; mask(); request(); },
    matches(max) {
      if (!matched) return null;
      const d = source.data;
      const found = [...matched].filter((i) => d.shown[i]); // in the order the service ranked them
      return { ids: found.slice(0, max).map((i) => d.ids[i]), total: found.length };
    },
    pause() {
      paused = true;
      cancelAnimationFrame(frame);
      frame = 0;
      lastFrame = 0;
      hover = null;
      tip.hidden = true;
    },
    resume() {
      paused = false;
      measure();
      request();
    },
    dispose() {
      if (!alive) return;
      alive = false;
      off();
      source.stop();
      cancelAnimationFrame(frame);
      frame = 0;
      clearTimeout(listTimer);
      observer?.disconnect();
      still?.removeEventListener('change', repaint);
      pale?.removeEventListener('change', repaint);
      renderer?.dispose();
    }
  };
}

function legendList(): HTMLElement {
  const row = (name: string, text: string, cls: string) => el('li', {}, el('span', { class: `key ${cls}`, 'aria-hidden': 'true' }), el('span', {}, el('b', {}, name), ` ${text}`));
  return el('ul', { class: 'brain-legend', hidden: true, 'aria-label': 'What a dot means' },
    row('Colour', 'is the kind, as in the list on the left', 'key-colour'),
    row('Size', 'is how often it was recalled', 'key-size'),
    row('Brightness', 'is how recently it was used', 'key-bright'),
    row('Ring', 'is a lesson that proved itself', 'key-ring'),
    row('Hollow', 'waits for your approval', 'key-hollow'),
    row('Flash', 'was recalled just now', 'key-flash'),
    row('Line', 'was recorded; dashed was learned from use; red contradicts', 'key-line'));
}
