// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { renderTimeline } from '../src/views/timeline.js';
import { mockBridge, flush, byText, mem } from './fixtures.js';

let root: HTMLElement;
beforeEach(() => { document.body.replaceChildren(); root = document.createElement('div'); document.body.append(root); });

const ev = (id: string, at: string, type: string, memoryId: string | null, data: unknown = {}) => ({ id, at, type, memoryId, data });

test('timeline links to existing memories and marks deleted ones', async () => {
  const spy = mockBridge({
    'events.list': { items: [
      ev('e3', '2026-12-02T09:00:00.000Z', 'deleted', 'GONE', { kind: 'skill' }),
      ev('e2', '2026-12-01T11:00:00.000Z', 'revised', '01MEM'),
      ev('e1', '2026-12-01T10:00:00.000Z', 'written', '01MEM', { kind: 'knowledge' })
    ], nextCursor: null },
    'memory.list': (p: any) => ({ items: p.ids.includes('01MEM') ? [mem] : [], nextCursor: null })
  });
  const opened: string[] = [];
  await renderTimeline(root, { onOpenMemory: (id) => opened.push(id) });
  expect(spy).toHaveBeenCalledWith('events.list', expect.objectContaining({ limit: expect.any(Number) }));
  const days = root.querySelectorAll('.day');
  expect(days).toHaveLength(2);
  expect(days[0].textContent).toContain('2026-12-02');
  const link = byText(root, 'button', 'revised · knowledge')!;
  expect(link).not.toBeNull();
  link.click();
  expect(opened).toEqual(['01MEM']);
  expect(root.textContent).toContain('deleted · skill');
  expect(root.textContent).toContain('deleted memory');
  expect(byText(root, 'button', 'deleted · skill')).toBeNull();
});

test('per-day count bars come from the events', async () => {
  mockBridge({
    'events.list': { items: [
      ev('e3', '2026-12-02T09:00:00.000Z', 'recalled', null),
      ev('e2', '2026-12-01T11:00:00.000Z', 'recalled', null),
      ev('e1', '2026-12-01T10:00:00.000Z', 'recalled', null)
    ], nextCursor: null }
  });
  await renderTimeline(root, { onOpenMemory: () => {} });
  const counts = [...root.querySelectorAll('.day-count')].map((x) => x.textContent);
  expect(counts).toEqual(['1', '2']);
  const bars = [...root.querySelectorAll<HTMLElement>('.day-bar > span')].map((x) => x.style.width);
  expect(bars).toEqual(['50%', '100%']);
});

test('paging loads the next page with the cursor', async () => {
  const spy = mockBridge({
    'events.list': (p: any) => p.cursor
      ? { items: [ev('e1', '2026-11-30T10:00:00.000Z', 'recalled', null)], nextCursor: null }
      : { items: [ev('e2', '2026-12-01T10:00:00.000Z', 'recalled', null)], nextCursor: 'c1' }
  });
  await renderTimeline(root, { onOpenMemory: () => {} });
  byText(root, 'button', 'Load older events')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenLastCalledWith('events.list', expect.objectContaining({ cursor: 'c1' }));
  expect(root.querySelectorAll('.day')).toHaveLength(2);
  expect(byText(root, 'button', 'Load older events')).toBeNull();
});

// Review 2026-12-22, item 12.
test('a page of events needs one memory.list call, not one get per memory', async () => {
  const spy = mockBridge({
    'events.list': { items: [ev('e2', '2026-12-01T11:00:00.000Z', 'revised', '01MEM'), ev('e1', '2026-12-01T10:00:00.000Z', 'written', '01OTHER')], nextCursor: null },
    'memory.list': { items: [mem], nextCursor: null }
  });
  await renderTimeline(root, { onOpenMemory: () => {} });
  const calls = spy.mock.calls.map(([m]) => m);
  expect(calls.filter((m) => m === 'memory.get')).toHaveLength(0);
  expect(calls.filter((m) => m === 'memory.list')).toHaveLength(1);
  expect(spy).toHaveBeenCalledWith('memory.list', expect.objectContaining({ ids: expect.arrayContaining(['01MEM', '01OTHER']) }));
});

test('recall events are hidden by default and shown on request', async () => {
  const spy = mockBridge({ 'events.list': { items: [], nextCursor: null } });
  await renderTimeline(root, { onOpenMemory: () => {} });
  const first = spy.mock.calls.find(([m]) => m === 'events.list')![1] as any;
  expect(first.types).toBeDefined();
  expect(first.types).not.toContain('recalled');
  byText(root, 'button', 'Show recalls')!.click();
  await flush();
  const last = spy.mock.calls.filter(([m]) => m === 'events.list').at(-1)![1] as any;
  expect(last.types).toBeUndefined();
});

test('days and times are shown in local time', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  try {
    mockBridge({ 'events.list': { items: [ev('e1', '2026-12-22T23:30:00.000Z', 'recalled', null)], nextCursor: null } });
    await renderTimeline(root, { onOpenMemory: () => {} });
    expect(root.querySelector('.day h3')!.textContent).toBe('2026-12-23');
    expect(root.querySelector('.event time')!.textContent).toBe('08:30');
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  }
});

test('a swept event opens its list with Undo, which calls housekeeping.undo', async () => {
  const spy = mockBridge({
    'events.list': { items: [
      ev('s2', '2026-12-02T03:00:00.000Z', 'swept', null, { sweepId: 'SW2', kind: 'delete', count: 3, ids: ['A', 'B', 'C'] }),
      ev('s1', '2026-12-01T03:00:00.000Z', 'swept', null, { sweepId: 'SW1', kind: 'archive', count: 2, ids: ['01MEM', 'GONE'] })
    ], nextCursor: null },
    'memory.list': (p: any) => ({ items: p.ids.includes('01MEM') ? [mem] : [], nextCursor: null }),
    'housekeeping.undo': { restored: 1 }
  });
  const opened: string[] = [];
  await renderTimeline(root, { onOpenMemory: (id) => opened.push(id) });
  expect(root.textContent).toContain('Retention deleted 3 memories');
  expect(byText(root, 'button', 'Retention deleted 3 memories')).toBeNull();
  byText(root, 'button', 'Retention archived 2 memories')!.click();
  await flush(); await flush();
  byText(root, 'button', 'Rust ownership')!.click();
  expect(opened).toEqual(['01MEM']);
  byText(root, 'button', 'Undo')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('housekeeping.undo', { sweepId: 'SW1' });
  expect(root.textContent).toContain('Restored 1 memory');
});

test('recalls_compacted appears only with Show recalls', async () => {
  const spy = mockBridge({
    'events.list': (p: any) => ({
      items: !p.types || p.types.includes('recalls_compacted')
        ? [ev('c1', '2026-11-01T00:00:00.000Z', 'recalls_compacted', null, { day: '2026-11-01', count: 5, ids: ['01MEM'] })]
        : [],
      nextCursor: null
    }),
    'memory.list': { items: [], nextCursor: null }
  });
  await renderTimeline(root, { onOpenMemory: () => {} });
  expect(spy.mock.calls[0][1]).toMatchObject({ types: expect.not.arrayContaining(['recalls_compacted']) });
  expect(root.textContent).not.toContain('Recalls on this day');
  byText(root, 'button', 'Show recalls')!.click();
  await flush(); await flush();
  expect(root.textContent).toContain('Recalls on this day: 5');
});

test('promotions and demotions read as sentences and open the lesson', async () => {
  mockBridge({
    'events.list': { items: [
      ev('e3', '2026-12-01T12:00:00.000Z', 'lesson_demoted', '01MEM', { net: 1, by: 'user' }),
      ev('e2', '2026-12-01T11:00:00.000Z', 'lesson_promoted', '01MEM', { net: 3, by: 'feedback' }),
      ev('e1', '2026-12-01T10:00:00.000Z', 'lesson_promoted', 'GONE', { net: 3, by: 'feedback' })
    ], nextCursor: null },
    'memory.list': { items: [mem], nextCursor: null }
  });
  const opened: string[] = [];
  await renderTimeline(root, { onOpenMemory: (id) => opened.push(id) });
  byText(root, 'button', `Lesson promoted: ${mem.title}`)!.click();
  byText(root, 'button', `Lesson demoted: ${mem.title}`)!.click();
  expect(opened).toEqual(['01MEM', '01MEM']);
  expect(root.textContent).toContain('Lesson promoted: deleted memory');
});

test('what reflection did is told in words', async () => {
  const stored = ['lesson', 'skill', 'rule', 'connection', 'known', 'merged', 'waiting', 'new_thing'];
  mockBridge({ 'events.list': { items: stored.map((s, i) => ev(`e${i}`, '2026-12-02T09:00:00.000Z', 'reflected', '01MEM', { stored: s })), nextCursor: null }, 'memory.list': { items: [mem], nextCursor: null } });
  await renderTimeline(root, { onOpenMemory: () => {} });
  expect([...root.querySelectorAll('.event button')].map((b) => b.textContent)).toEqual([
    'Reflection: new lesson', 'Reflection: new skill', 'Reflection: proposed rule', 'Reflection: connected two memories', 'Reflection: more support',
    'Reflection: merged two memories', 'Reflection: a question for you', 'Reflection']);
});
