// @vitest-environment jsdom
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { BRAIN_FLAGS, KINDS, STATUSES } from '@hypersynapse/protocol/constants';
import { mockBridge, eventLog } from './fixtures.js';
import { HOME, project, type Camera } from '../src/brain/camera.js';
import { position } from '../src/brain/layout.js';
import { histogram } from '../src/brain/growth.js';

const drawn = vi.hoisted(() => ({ scenes: [] as any[], dims: [] as number[][], lines: [] as any[], flashes: [] as number[][], disposed: 0, none: false, lost: null as any }));
vi.mock('../src/brain/renderer.js', async (original) => ({
  ...(await original()) as any,
  createRenderer: (_c: unknown, onLost: unknown) => {
    if (drawn.none) return null;
    drawn.lost = onLost;
    return {
      setDots() {}, updateDots() {}, setDim: (d: Uint8Array) => drawn.dims.push([...d]), setLines: (l: any) => { drawn.lines = l; },
      flash: (i: number[]) => drawn.flashes.push(i), draw: (s: any) => drawn.scenes.push(s), busy: () => false, dispose: () => { drawn.disposed += 1; }
    };
  }
}));
const { createBrainView } = await import('../src/views/brain.js');

const S = { w: 1000, h: 700 };
const NOW = Date.parse('2026-06-01T12:00:00Z');
let memories: Array<{ id: string; kind: string; title: string; recalls: number; created: number; status: string }>;
let events: any[];
let media: Record<string, boolean>;
let opts: any;
let view: ReturnType<typeof createBrainView>;
let spy: ReturnType<typeof mockBridge>;

function page(p: any) {
  const rows = memories.map((m, i) => ({ ...m, seq: i + 1 })).filter((m) => (p.ids ? p.ids.includes(m.id) : (p.statuses ?? ['active', 'proposed']).includes(m.status)));
  return { kinds: [...KINDS], statuses: [...STATUSES], total: rows.length, next: null, columns: {
    seq: rows.map((r) => r.seq), id: rows.map((r) => r.id), kind: rows.map((r) => KINDS.indexOf(r.kind as any)), status: rows.map((r) => STATUSES.indexOf(r.status as any)), flags: rows.map((r) => (r.id === 'm29' ? BRAIN_FLAGS.reflected : 0)),
    createdAt: rows.map((r) => r.created), lastUsedAt: rows.map(() => null), recallCount: rows.map((r) => r.recalls) } };
}
const seed = (n: number, over: any = {}) => { memories = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, kind: KINDS[i % 9], title: `Title ${i}`, recalls: i, created: NOW / 1000 - (n - i) * 86_400, status: 'active', ...over })); };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const $ = <T extends HTMLElement = HTMLElement>(q: string) => view.element.querySelector<T>(q)!;
const canvas = () => $<HTMLCanvasElement>('canvas');
const camera = (): Camera => drawn.scenes.at(-1).camera;
const at = (id: string, c = camera()) => { const m = memories.find((x) => x.id === id)!; const o = new Float32Array(3); project(c, S, ...position(id, m.kind as any, 'brain'), o); return o; };
const pointer = (type: string, x: number, y: number, o: any = {}) => {
  const e: any = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, ...o });
  e.pointerId = 1;
  canvas().dispatchEvent(e);
};
const press = async (x: number, y: number) => { pointer('pointerdown', x, y); pointer('pointerup', x, y); await advance(50); };
const key = async (k: string, target: HTMLElement = canvas()) => { target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); await advance(1500); };
async function open(over: any = {}) {
  spy = mockBridge({
    'brain.page': page, 'events.list': eventLog(() => events),
    'brain.titles': (p: any) => ({ items: memories.filter((m) => p.ids.includes(m.id)).map((m) => ({ id: m.id, title: m.title })) }),
    'brain.connections': { links: [], associations: [], total: 0 }, 'brain.match': { seqs: [], total: 0 }, ...over
  });
  view = createBrainView(opts);
  document.body.replaceChildren(view.element);
  await advance(1500);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  Object.assign(drawn, { scenes: [], dims: [], lines: [], flashes: [], disposed: 0, none: false });
  events = [];
  media = { '(prefers-reduced-motion: reduce)': true };
  window.matchMedia = ((q: string) => ({ matches: media[q] ?? false, addEventListener() {}, removeEventListener() {} })) as any;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(S.w);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(S.h);
  HTMLElement.prototype.setPointerCapture = () => {};
  opts = { onOpen: vi.fn(), onCrowd: vi.fn(), onClear: vi.fn(), onUnavailable: vi.fn(), onCompose: vi.fn(), onData: vi.fn() };
});
afterEach(() => { view?.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); });

test('a click on a dot opens it, a click on nothing clears', async () => {
  seed(30);
  await open();
  const p = at('m29');
  await press(p[0], p[1]);
  expect(opts.onOpen).toHaveBeenCalledWith('m29');
  await press(2, 2);
  expect(opts.onClear).toHaveBeenCalledTimes(1);
});

test('a click on a crowd names everyone there and can zoom in', async () => {
  seed(2);
  await open();
  const { pos } = view.source.data; // put both in the same place
  pos.set(pos.slice(0, 3), 3);
  const p = at('m0');
  await press(p[0], p[1]);
  const [ids, zoomIn] = opts.onCrowd.mock.calls[0];
  expect(ids).toEqual(['m1', 'm0']); // most used first
  zoomIn();
  await advance(1500);
  expect(camera().zoom).toBeGreaterThan(3);
});

test('dragging turns, right-drag and Shift-drag pan, the wheel zooms, and none of them is a click', async () => {
  seed(30);
  await open();
  const start = camera();
  pointer('pointerdown', 500, 350); pointer('pointermove', 560, 350); pointer('pointerup', 560, 350);
  await advance(100);
  expect(camera().yaw).not.toBe(start.yaw);
  canvas().dispatchEvent(new WheelEvent('wheel', { deltaY: -800, clientX: 500, clientY: 350, cancelable: true }));
  await advance(1500);
  const zoomed = camera();
  expect(zoomed.zoom).toBeGreaterThan(4);
  for (const how of [{ button: 2 }, { shiftKey: true }]) {
    const before = camera();
    pointer('pointerdown', 500, 350, how); pointer('pointermove', 540, 350, how); pointer('pointerup', 540, 350, how);
    await advance(100);
    expect(camera().yaw).toBe(before.yaw);
    expect(camera().x).toBeLessThan(before.x);
  }
  expect(opts.onOpen).not.toHaveBeenCalled();
  expect(opts.onClear).not.toHaveBeenCalled();
});

test('the keyboard turns, zooms, resets, lists what is in view and backs out', async () => {
  seed(30);
  await open();
  expect(canvas().getAttribute('role')).toBe('application');
  expect(canvas().getAttribute('aria-label')).toContain('30 memories');
  await key('ArrowLeft');
  expect(camera().yaw).not.toBe(HOME.yaw);
  await key('+');
  expect(camera().zoom).toBeGreaterThan(1);
  await key('-');
  await key('Home');
  expect(camera()).toMatchObject({ zoom: 1, x: 0, y: 0 });
  canvas().focus();
  await key('Enter');
  const list = $('[role="listbox"]');
  expect(document.activeElement).toBe(list);
  const options = [...list.querySelectorAll('[role="option"]')];
  expect(options).toHaveLength(30);
  expect(options[0].textContent).toContain('Title 29'); // most used first
  expect(options[0].textContent).toMatch(/, from reflection\)$/);
  expect(options[1].textContent).not.toContain('reflection');
  await key('ArrowDown', list);
  expect(list.getAttribute('aria-activedescendant')).toBe(options[1].id);
  await key('Enter', list);
  expect(opts.onOpen).toHaveBeenCalledWith('m28');
  await key('Escape');
  expect(opts.onClear).toHaveBeenCalled();
});

test('selecting dims the rest and draws at most 200 lines, saying how many there are', async () => {
  seed(300);
  const links = Array.from({ length: 150 }, (_, i) => ({ id: `l${i}`, from: 'm0', to: `m${i + 1}`, type: i ? 'related' : 'contradicts' }));
  const associations = Array.from({ length: 120 }, (_, i) => ({ a: 'm0', b: `m${i + 160}`, strength: 0.5 }));
  await open({ 'brain.connections': { links, associations, total: 640 } });
  view.select('m0');
  await advance(100);
  expect(drawn.lines).toHaveLength(200);
  expect(drawn.lines[0]).toEqual({ from: 0, to: 1, dashed: false, strength: 1, danger: true });
  expect(drawn.lines[199]).toMatchObject({ dashed: true, strength: 0.5 });
  expect(view.element.textContent).toContain('Showing 200 of 640 connections');
  const dim = drawn.dims.at(-1)!;
  expect([dim[0], dim[1], dim[299]]).toEqual([0, 0, 1]);
  view.select(null);
  await advance(50);
  expect(drawn.lines).toHaveLength(0);
  expect(drawn.dims.at(-1)!.slice(0, 300).every((d) => d === 0)).toBe(true);
});

test('search and filters dim what does not match, and dimmed dots cannot be clicked', async () => {
  seed(30);
  await open({ 'brain.match': { seqs: [4], total: 1 } });
  await view.setFilters({ search: 'zebra' });
  await advance(50);
  expect(drawn.dims.at(-1)!.slice(0, 5)).toEqual([1, 1, 1, 0, 1]);
  const p = at('m29');
  await press(p[0], p[1]);
  expect(opts.onOpen).not.toHaveBeenCalled();
  await view.setFilters(null);
  view.isolate('skill');
  await advance(50);
  expect(drawn.dims.at(-1)!.slice(0, 9).filter((d) => d === 0)).toHaveLength(1);
});

test('asking for archived memories loads them', async () => {
  seed(3);
  memories[1].status = 'archived';
  await open();
  expect(view.source.data.count).toBe(2);
  await view.setFilters({ status: ['archived'] });
  await advance(1500);
  expect(view.source.data.ids).toEqual(['m1']);
});

test('a recall flashes its dots', async () => {
  seed(5);
  await open();
  events = [{ id: 'E1', at: new Date(NOW).toISOString(), type: 'recalled', memoryId: null, data: { ids: ['m3'] } }];
  await advance(2500);
  expect(drawn.flashes).toEqual([[3]]);
});

test('markup and odd text in a title stay text', async () => {
  seed(3);
  memories[2].title = '<img src=x onerror=alert(1)>';
  memories[1].title = `${'long '.repeat(40)}`;
  await open();
  await key('Enter');
  expect(view.element.querySelector('img')).toBeNull();
  expect(view.element.textContent).toContain('<img src=x onerror=alert(1)>');
  const label = $('.brain-label');
  expect(label.getAttribute('dir')).toBe('auto');
});

test('the wheel zooms with the pointer over a name too', async () => {
  seed(30);
  await open();
  await advance(500);
  $('.brain-label').dispatchEvent(new WheelEvent('wheel', { deltaY: -800, clientX: 500, clientY: 350, cancelable: true, bubbles: true }));
  await advance(1500);
  expect(camera().zoom).toBeGreaterThan(4);
});

test('a chosen memory keeps its name among many dimmed dots', async () => {
  seed(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240);
  await open();
  view.select('m1');
  await advance(1500);
  const own = [...view.element.querySelectorAll<HTMLElement>('.brain-label')].find((l) => l.textContent === memories[1].title)!;
  expect(own.style.visibility).toBe('visible');
});

test('an empty vault says how memories arrive; a small one shows the outline and larger dots; a large one does not', async () => {
  memories = [];
  await open();
  expect(view.element.textContent).toContain('No memories yet. They appear here as your app saves them.');
  [...view.element.querySelectorAll('button')].find((b) => b.textContent === 'New memory')!.click();
  expect(opts.onCompose).toHaveBeenCalled();
  view.dispose();
  seed(40);
  await open();
  expect(drawn.scenes.at(-1)).toMatchObject({ outline: 1, dotScale: 1.8 });
  view.dispose();
  seed(301);
  await open();
  expect(drawn.scenes.at(-1)).toMatchObject({ outline: 0, dotScale: 1 });
});

test('drawing stops once nothing moves, and the camera is then readable', async () => {
  seed(30);
  await open();
  const n = drawn.scenes.length;
  await advance(5000);
  expect(drawn.scenes.length).toBe(n);
  expect(canvas().dataset.camera!.split(',')).toHaveLength(5);
});

test('it turns slowly until touched, for half a minute at most, and never with reduced motion', async () => {
  seed(30);
  await open();
  expect(camera().yaw).toBe(HOME.yaw);
  view.dispose();
  media = {};
  await open();
  const a = camera().yaw;
  await advance(1000);
  expect(camera().yaw).toBeGreaterThan(a);
  await advance(32_000);
  const b = drawn.scenes.length;
  await advance(3000);
  expect(drawn.scenes.length).toBe(b);
});

test('growth plays from the first memory to now, with a readable count', async () => {
  media = {};
  seed(400);
  await open();
  const play = [...view.element.querySelectorAll('button')].find((b) => b.textContent === 'Watch it grow')!;
  play.click();
  await advance(3000);
  const early = drawn.scenes.at(-1);
  expect(early.now).toBeLessThan(NOW / 1000);
  expect(early.span).toBeGreaterThan(0);
  await advance(13_000);
  expect(drawn.scenes.at(-1)).toMatchObject({ now: Infinity, span: 0 });
  expect(view.element.textContent).toContain('400 memories');
});

test('a memory dated next year counts as now in the histogram', () => {
  const now = NOW / 1000, year = 365 * 86_400;
  const created = Float64Array.from([now - 100, now - 50, now, now + year, 5]);
  const h = histogram(created, Uint8Array.from([1, 1, 1, 1, 0]), 5, now, 10);
  expect([h.from, h.to]).toEqual([now - 100, now]);
  expect(h.bins).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 2]);
  expect(histogram(new Float64Array(0), new Uint8Array(0), 0, now, 3)).toEqual({ from: now, to: now, bins: [0, 0, 0] });
});

test('a failed load says so and can be tried again', async () => {
  seed(5);
  let fail = true;
  await open({ 'brain.page': (p: any) => { if (fail) throw new Error('busy'); return page(p); } });
  expect(view.element.querySelector('[role="alert"]')!.textContent).toContain('busy');
  fail = false;
  [...view.element.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!.click();
  await advance(500);
  expect(view.element.querySelector('[role="alert"]')).toBeNull();
  expect(view.element.textContent).toContain('5 memories');
});

test('without WebGL2 the host is told, and the data still loads', async () => {
  drawn.none = true;
  seed(5);
  await open();
  expect(opts.onUnavailable).toHaveBeenCalledTimes(1);
  expect(view.source.data.loaded).toBe(true);
});

test('a context lost for good reports itself', async () => {
  seed(5);
  await open();
  drawn.lost(false);
  await advance(50);
  expect(opts.onUnavailable).not.toHaveBeenCalled();
  drawn.lost(true);
  expect(opts.onUnavailable).toHaveBeenCalledTimes(1);
});

test('a view disposed while loading paints nothing later and leaves no timer', async () => {
  seed(5);
  let answer!: () => void;
  spy = mockBridge({ 'brain.page': (p: any) => new Promise((r) => { answer = () => r(page(p)); }), 'events.list': { items: [], nextCursor: null } });
  view = createBrainView(opts);
  await advance(100);
  view.dispose();
  const n = drawn.scenes.length;
  answer();
  await advance(5000);
  expect(drawn.scenes.length).toBe(n);
  expect(drawn.disposed).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

test('a late connections answer for another memory is dropped', async () => {
  seed(5);
  const answers: Record<string, () => void> = {};
  await open({ 'brain.connections': (p: any) => new Promise((r) => { answers[p.ids[0]] = () => r({ links: [{ id: 'l', from: p.ids[0], to: 'm4', type: 'related' }], associations: [], total: 1 }); }) });
  view.select('m0');
  view.select('m1');
  await advance(10);
  answers.m1(); answers.m0();
  await advance(50);
  expect(drawn.lines).toEqual([expect.objectContaining({ from: 1, to: 4 })]);
});

const lit = () => drawn.dims.at(-1)!.flatMap((d, i) => (d === 0 && i < view.source.data.count ? [view.source.data.ids[i]] : []));

test('changing the status filter keeps the chosen memory and its own connections in front', async () => {
  seed(30);
  memories[0].status = 'archived';
  await open({ 'brain.connections': { links: [{ id: 'l', from: 'm20', to: 'm21', type: 'about' }], associations: [], total: 1 } });
  view.select('m20');
  await advance(500);
  expect(lit()).toEqual(['m20', 'm21']);
  await view.setFilters({ status: ['active', 'proposed', 'archived'] });
  await advance(1500);
  expect(lit()).toEqual(['m20', 'm21']);
  expect(drawn.lines.map((l: any) => [view.source.data.ids[l.from], view.source.data.ids[l.to]])).toEqual([['m20', 'm21']]);
  await view.setFilters({ status: ['archived'] }); // neither is there now
  await advance(1500);
  expect(drawn.lines).toEqual([]);
  expect(lit()).toEqual(['m0']);
});

test('no line points at a dot that is gone while other memories load', async () => {
  seed(30);
  let hold: (() => void) | null = null;
  let slow = false;
  await open({ 'brain.page': (p: any) => (slow ? new Promise((r) => { hold = () => r(page(p)); }) : page(p)), 'brain.connections': { links: [{ id: 'l', from: 'm20', to: 'm21', type: 'about' }], associations: [], total: 1 } });
  view.select('m20');
  await advance(500);
  expect(drawn.lines).toHaveLength(1);
  slow = true;
  void view.setFilters({ status: ['archived'] });
  await advance(200);
  expect(view.source.data.count).toBe(0);
  expect(drawn.lines).toEqual([]);
  hold!();
  await advance(200);
});

test('a memory opened before the brain knows it dims nothing, and is in front once it arrives', async () => {
  seed(3);
  await open();
  view.pause();
  memories.push({ id: 'new', kind: 'goal', title: 'New', recalls: 0, created: NOW / 1000, status: 'active' });
  events = [{ id: 'E1', at: new Date(NOW).toISOString(), type: 'written', memoryId: 'new', data: {} }];
  view.select('new');
  await advance(100);
  expect(lit()).toEqual(['m0', 'm1', 'm2']);
  view.resume();
  await advance(5000);
  expect(lit()).toEqual(['new']);
});

test('the matches of a search are known when a status change is done', async () => {
  seed(5);
  await open({ 'brain.match': async () => { await new Promise((r) => setTimeout(r, 10)); return { seqs: [2, 3], total: 2 }; } });
  const change = view.setFilters({ status: ['active'], search: 'x' }).then(() => view.matches(10));
  await advance(200);
  expect(await change).toEqual({ ids: ['m1', 'm2'], total: 2 });
});

test('time spent minimised or covered does not count as slow drawing', async () => {
  media = {};
  seed(30);
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((f) => frames.push(f));
  await open();
  let t = 1000;
  const step = (ms: number) => { t += ms; for (const f of frames.splice(0)) f(t); };
  for (let i = 0; i < 5; i += 1) step(16);
  for (let i = 0; i < 3; i += 1) { step(60_000); step(16); }
  expect(drawn.scenes.at(-1).quality).toEqual({ scale: 1, glow: true });
  for (let i = 0; i < 12; i += 1) step(300); // really slow
  expect(drawn.scenes.at(-1).quality.scale).toBeLessThan(1);
});

test('an entry in the keyboard list opens what it says, also after everything was read again', async () => {
  seed(5);
  await open();
  const list = $('.brain-list');
  await key('Enter');
  await key('End', list);
  expect(list.querySelector('[aria-selected=true]')!.textContent).toContain('Title 0');
  memories[0].status = 'archived'; // every index moves
  events = [{ id: 'E1', at: new Date(NOW).toISOString(), type: 'swept', memoryId: null, data: {} }];
  await advance(4000);
  await key('Enter', list);
  expect(opts.onOpen.mock.calls).toEqual([['m0']]);
});
