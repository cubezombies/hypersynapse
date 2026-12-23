// @vitest-environment jsdom
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { KINDS, STATUSES } from '@hypersynapse/protocol/constants';
import { mockBridge, eventLog } from './fixtures.js';
import { createBrainSource, type Change, type BrainSource } from '../src/brain/data.js';

interface M { seq: number; id: string; kind: string; status: string; recalls: number; used?: number }
let memories: M[];
let events: any[];
let source: BrainSource;
let seen: Change[];
let visible: string;
let eventSeq = 0;

const add = (id: string, over: Partial<M> = {}) => { const m = { seq: memories.length + 1, id, kind: 'knowledge', status: 'active', recalls: 0, ...over }; memories.push(m); return m; };
const event = (type: string, memoryId: string | null = null, data: any = {}) =>
  events.unshift({ id: `E${String(++eventSeq).padStart(6, '0')}`, at: new Date().toISOString(), type, memoryId, data });
function page(p: any) {
  const all = memories.filter((m) => (p.ids ? p.ids.includes(m.id) : m.seq > (p.after ?? 0) && (p.statuses ?? ['active', 'proposed']).includes(m.status)));
  const rows = all.slice(0, p.ids ? 200 : 2); // the test's service pages by two, whatever is asked for
  return {
    kinds: [...KINDS], statuses: [...STATUSES], total: memories.filter((m) => m.status !== 'archived').length,
    next: !p.ids && all.length > rows.length ? rows.at(-1)!.seq : null,
    columns: {
      seq: rows.map((r) => r.seq), id: rows.map((r) => r.id), kind: rows.map((r) => KINDS.indexOf(r.kind as any)), status: rows.map((r) => STATUSES.indexOf(r.status as any)),
      flags: rows.map(() => 0), createdAt: rows.map(() => 1000), lastUsedAt: rows.map((r) => r.used ?? null), recallCount: rows.map((r) => r.recalls)
    }
  };
}
const listEvents = eventLog(() => events);
const bridge = (over: any = {}) => mockBridge({
  'brain.page': page, 'events.list': listEvents,
  'brain.titles': (p: any) => ({ items: memories.filter((m) => p.ids.includes(m.id)).map((m) => ({ id: m.id, title: `T ${m.id}` })) }), ...over
});
const types = () => seen.map((c) => c.type);
const shownIds = () => source.data.ids.filter((_, i) => source.data.shown[i]);
const place = (id: string) => { const i = source.data.index.get(id)!; return [...source.data.pos.slice(i * 3, i * 3 + 3)]; };
const tick = (ms = 2000) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  memories = []; events = []; seen = []; visible = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible as any);
  source = createBrainSource();
  source.on((c) => seen.push(c));
});
afterEach(() => { source.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

test('pages arrive in order and the first is usable at once', async () => {
  for (const id of ['a', 'b', 'c', 'd', 'e']) add(id);
  bridge();
  const counts: number[] = [];
  source.on((c) => { if (c.type === 'page') counts.push(source.data.count); });
  await source.load();
  expect(types()).toEqual(['page', 'page', 'page', 'loaded']);
  expect(counts).toEqual([2, 4, 5]);
  expect(source.data).toMatchObject({ total: 5, loaded: true, error: null });
  expect(shownIds()).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(place('a').some((v) => v !== 0)).toBe(true);
});

test('an empty vault loads', async () => {
  bridge();
  await source.load();
  expect(source.data).toMatchObject({ count: 0, total: 0, loaded: true });
});

test('a memory written while loading appears once', async () => {
  for (const id of ['a', 'b', 'c']) add(id);
  let calls = 0;
  bridge({ 'brain.page': (p: any) => { if (!p.ids && ++calls === 1) { const r = page(p); add('new'); event('written', 'new'); return r; } return page(p); } });
  await source.load();
  source.watch();
  await tick();
  expect(shownIds().sort()).toEqual(['a', 'b', 'c', 'new']);
  expect(source.data.count).toBe(4);
});

test('a failed page keeps what is loaded, and retry goes on from there', async () => {
  for (const id of ['a', 'b', 'c', 'd']) add(id);
  let fail = true;
  const spy = bridge({ 'brain.page': (p: any) => { if (p.after === 2 && fail) throw new Error('lost'); return page(p); } });
  await source.load();
  expect(types()).toEqual(['page', 'error']);
  expect(source.data).toMatchObject({ count: 2, loaded: false });
  expect((source.data.error as Error).message).toBe('lost');
  fail = false;
  await source.retry();
  expect(source.data).toMatchObject({ count: 4, loaded: true, error: null });
  expect(spy.mock.calls.filter((c) => c[0] === 'brain.page').map((c: any) => c[1].after)).toEqual([undefined, 2, 2]);
});

test('a recall reports its memories and takes their count from the vault', async () => {
  add('a'); add('b', { recalls: 3 });
  bridge();
  await source.load();
  source.watch();
  Object.assign(memories[1], { recalls: 4, used: 5000 });
  event('recalled', null, { ids: ['b', 'unknown'] });
  await tick();
  expect(seen.at(-1)).toEqual({ type: 'recalled', ids: ['b'] });
  const i = source.data.index.get('b')!;
  expect(source.data.recalls[i]).toBe(4);
  expect(source.data.lastUsed[i]).toBe(5000);
  expect(types()).not.toContain('changed');
  // The same event is not counted again.
  await tick();
  expect(source.data.recalls[i]).toBe(4);
});

test('changes reach their dot; a deleted memory disappears and others keep their index and place', async () => {
  for (const id of ['a', 'b', 'c']) add(id);
  bridge();
  await source.load();
  source.watch();
  const before = [source.data.index.get('c'), place('c')];
  memories = memories.filter((m) => m.id !== 'a');
  memories.find((m) => m.id === 'b')!.status = 'archived';
  event('deleted', 'a'); event('archived', 'b', { status: 'archived' });
  await tick();
  expect(shownIds()).toEqual(['c']);
  expect([source.data.index.get('c'), place('c')]).toEqual(before);
  expect(source.data.total).toBe(1);
  memories.find((m) => m.id === 'b')!.status = 'active';
  event('revised', 'b');
  await tick();
  expect(shownIds()).toEqual(['b', 'c']);
});

test('a changed kind moves the dot to its new region', async () => {
  add('a');
  bridge();
  await source.load();
  source.watch();
  const before = place('a');
  memories[0].kind = 'skill';
  event('revised', 'a');
  await tick();
  expect(place('a')).not.toEqual(before);
});

test('a restored backup reloads everything', async () => {
  for (const id of ['a', 'b', 'c']) add(id);
  bridge();
  await source.load();
  source.watch();
  memories = [];
  add('z');
  event('restored');
  await tick();
  expect(types().at(-1)).toBe('reloaded');
  expect(source.data.ids).toEqual(['z']);
  expect(source.data.loaded).toBe(true);
});

test('more than 1,000 waiting events reload instead', async () => {
  add('a');
  bridge();
  await source.load();
  source.watch();
  for (let i = 0; i < 1001; i += 1) event('recalled', null, { ids: ['a'] });
  await tick();
  expect(types().at(-1)).toBe('reloaded');
  expect(types()).not.toContain('recalled');
});

test('nothing is polled while the page is hidden, and coming back looks at once', async () => {
  add('a');
  const spy = bridge();
  await source.load();
  source.watch();
  visible = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  const n = spy.mock.calls.length;
  await tick(20_000);
  expect(spy.mock.calls.length).toBe(n);
  event('recalled', null, { ids: ['a'] });
  visible = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(0);
  expect(types().at(-1)).toBe('recalled');
});

test('a failed poll is tried again', async () => {
  add('a');
  let down = false;
  bridge({ 'events.list': (p: any) => { if (down) throw new Error('busy'); return listEvents(p); } });
  await source.load();
  source.watch();
  down = true;
  event('recalled', null, { ids: ['a'] });
  await tick();
  expect(types().at(-1)).toBe('loaded');
  down = false;
  await tick();
  expect(types().at(-1)).toBe('recalled');
});

test('a pause stops polling but lets a load finish', async () => {
  add('a'); add('b'); add('c');
  let answer!: () => void;
  const spy = bridge({ 'brain.page': (p: any) => (p.after ? new Promise((r) => { answer = () => r(page(p)); }) : page(p)) });
  const loading = source.load();
  await tick(0);
  source.watch();
  source.pause();
  answer();
  await loading;
  expect(source.data).toMatchObject({ count: 3, loaded: true });
  const n = spy.mock.calls.length;
  await tick(10_000);
  expect(spy.mock.calls.length).toBe(n);
  event('recalled', null, { ids: ['a'] });
  source.watch();
  await tick(0);
  expect(types().at(-1)).toBe('recalled');
});

test('after stop, a late answer changes nothing and no timer is left', async () => {
  add('a'); add('b'); add('c');
  let answer!: (v: unknown) => void;
  bridge({ 'brain.page': (p: any) => (p.after ? new Promise((r) => { answer = () => r(page(p)); }) : page(p)) });
  const loading = source.load();
  await tick(0);
  source.watch();
  source.stop();
  const n = seen.length;
  answer(null);
  await loading;
  await tick(10_000);
  expect(seen.length).toBe(n);
  expect(source.data.count).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('titles are asked for once, in batches, and again after a revision', async () => {
  for (let i = 0; i < 250; i += 1) add(`m${i}`);
  const spy = bridge();
  await source.load();
  const ids = [...memories.map((m) => m.id), 'gone'];
  const asked = () => spy.mock.calls.filter((c) => c[0] === 'brain.titles').map((c: any) => c[1].ids.length);
  await Promise.all([source.titles(ids), source.titles(ids)]);
  await source.titles(ids);
  expect(asked()).toEqual([200, 51]);
  expect(source.data.title('m7')).toBe('T m7');
  expect(source.data.title('gone')).toBeUndefined();
  source.watch();
  event('revised', 'm7');
  await tick();
  await source.titles(['m7', 'm8']);
  expect(asked()).toEqual([200, 51, 1]);
});

test('changes keep arriving after the clock was set back', async () => {
  add('a');
  event('written', 'a');
  bridge();
  await source.load();
  source.watch();
  await tick();
  vi.setSystemTime(Date.now() - 600_000);
  add('b');
  events.unshift({ id: 'A-lower-id', at: new Date().toISOString(), type: 'written', memoryId: 'b', data: {} });
  await tick();
  expect(shownIds()).toEqual(['a', 'b']);
});

test('an event log that was replaced reloads everything', async () => {
  add('a'); add('b');
  event('written', 'a'); event('written', 'b');
  bridge();
  await source.load();
  source.watch();
  await tick();
  memories.pop();
  events = [{ id: 'other', at: new Date().toISOString(), type: 'written', memoryId: 'a', data: {} }];
  await tick();
  expect(types().at(-1)).toBe('reloaded');
  expect(shownIds()).toEqual(['a']);
  const n = seen.length;
  await tick(6000);
  expect(seen.length).toBe(n);
});

test('a reflection that only connects memories is still a change', async () => {
  add('a'); add('b');
  bridge();
  await source.load();
  source.watch();
  await tick(0);
  seen.length = 0;
  event('reflected', 'a', { ids: ['a', 'b'], stored: 'connection' });
  await tick();
  expect(seen).toContainEqual({ type: 'changed', ids: ['a', 'b'] });
});

test('every look is told of, and none while the window is hidden', async () => {
  add('a');
  bridge();
  await source.load();
  let looks = 0;
  source.onLook(() => { looks += 1; });
  source.watch();
  await tick(0);
  await tick();
  expect(looks).toBe(2);
  visible = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(10_000);
  expect(looks).toBe(2);
});
