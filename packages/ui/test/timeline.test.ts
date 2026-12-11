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
    'memory.get': (p: any) => { if (p.id === '01MEM') return mem; throw Object.assign(new Error('no such memory'), { code: -32004 }); }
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
