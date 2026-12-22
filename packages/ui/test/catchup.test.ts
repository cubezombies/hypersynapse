// @vitest-environment jsdom
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mockBridge, byText } from './fixtures.js';
import { createCatchUp, sentence, type CatchUp } from '../src/views/catchup.js';

const NOW = Date.parse('2026-06-04T12:00:00.000Z');
const iso = (ago = 0) => new Date(NOW - ago).toISOString();
const DAY = 86_400_000;
let panel: CatchUp;
let opts: any;
let result: any;
let spy: ReturnType<typeof mockBridge>;

const item = (type: string, over: any = {}) => ({ type, at: iso(), memoryIds: ['a'], count: 1, ...over });
const section = (id: string, items: any[], total = items.length) => ({ id, total, items });
const settle = () => vi.advanceTimersByTimeAsync(0);
const calls = (m: string) => spy.mock.calls.filter((c) => c[0] === m).map((c) => c[1] as any);
const text = () => panel.element.textContent!;
const press = async (label: string) => { byText(panel.element, 'button', label)!.click(); await settle(); };

async function open(sections: any[], over: any = {}, table: any = {}) {
  result = { since: iso(2 * DAY), until: iso(), sections };
  spy = mockBridge({
    'catchup.get': () => structuredClone(result), 'catchup.seen': { ok: true },
    'brain.titles': (p: any) => ({ items: p.ids.map((id: string) => ({ id, title: `Title ${id}` })) }),
    'housekeeping.undo': { restored: 2 }, 'rules.approve': { memory: {} }, 'rules.reject': { memory: {} }, ...table
  });
  opts = { onOpen: vi.fn(), onHighlight: vi.fn(), onFly: vi.fn(), onChanged: vi.fn(), onCount: vi.fn(), readOnly: false, kindOf: () => 'lesson', ...over };
  panel = createCatchUp(opts);
  document.body.replaceChildren(panel.element);
  await panel.refresh();
  await settle();
}
beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { panel?.dispose(); vi.useRealTimers(); });

test('every kind of item has its sentence', () => {
  const title = (id: string) => ({ a: 'Cache first', b: 'Ask' })[id];
  const say = (type: string, over: any = {}, kind: any = 'skill') => sentence(item(type, over), title, () => kind ?? undefined);
  expect(say('rule_proposed')).toBe('Proposed rule: “Cache first”');
  expect(say('written')).toBe('New skill: “Cache first”');
  expect(say('written', {}, 'episode')).toBe('New experience: “Cache first”');
  expect(say('written', {}, null)).toBe('New memory: “Cache first”');
  expect(say('lesson_promoted')).toBe('Proved itself: “Cache first”');
  expect(say('lesson_demoted')).toBe('No longer a proven lesson: “Cache first”');
  expect(say('recalls', { count: 52 })).toBe('52 recalls. Used most:');
  expect(say('recalls', { count: 1 })).toBe('1 recall. Used most:');
  expect(say('archived', { count: 30 })).toBe('Archived 30 unused memories');
  expect(say('archived', { count: 1 })).toBe('Archived 1 unused memory');
  expect(say('deleted', { count: 4, memoryIds: [] })).toBe('Deleted 4 long-unused memories');
  expect(say('something_new')).toBe('');
});

test('it shows what happened, in order, and counts what needs you', async () => {
  await open([section('needs_you', [item('rule_proposed')]), section('learned', Array.from({ length: 50 }, () => item('written')), 60), section('used', [item('recalls', { count: 1234, memoryIds: ['a', 'b', 'c', 'd', 'e', 'f'] })], 1234)]);
  expect([...panel.element.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['Needs you (1)', 'Learned (60)', 'Used (1,234)']);
  expect(text()).toContain('New lesson: “Title a”');
  expect(text()).toContain('and 10 more');
  expect(text()).toContain('Title e');
  expect(text()).not.toContain('Title f');
  expect(text()).toMatch(/Since \S+ \d{1,2}[:.]\d{2}/);
  expect(opts.onCount).toHaveBeenLastCalledWith(1);
});

test('nothing new says so', async () => {
  await open([]);
  expect(text()).toMatch(/Nothing new since \S+ \d{1,2}[:.]\d{2}\./);
  expect(opts.onCount).toHaveBeenLastCalledWith(0);
});

test('sections and types it does not know are ignored', async () => {
  await open([section('reflected', [item('connected', { memoryIds: ['a', 'b'] })]), section('learned', [item('dreamt'), item('written')])]);
  expect(panel.element.querySelectorAll('h3')).toHaveLength(1);
  expect(panel.element.querySelectorAll('li')).toHaveLength(1);
});

test('pointing at an item lights its memories up; a click flies there and opens a single one', async () => {
  await open([section('learned', [item('written')]), section('tidied', [item('archived', { memoryIds: ['b', 'c'], count: 2 })])]);
  const [one, many] = [...panel.element.querySelectorAll<HTMLButtonElement>('button.catch-item')];
  one.dispatchEvent(new Event('pointerenter'));
  expect(opts.onHighlight).toHaveBeenLastCalledWith(['a']);
  one.dispatchEvent(new Event('pointerleave'));
  expect(opts.onHighlight).toHaveBeenLastCalledWith([]);
  one.click();
  expect(opts.onFly).toHaveBeenLastCalledWith(['a']);
  expect(opts.onOpen).toHaveBeenCalledWith('a');
  many.click();
  expect(opts.onFly).toHaveBeenLastCalledWith(['b', 'c']);
  expect(opts.onOpen).toHaveBeenCalledTimes(1);
});

test('approving a rule removes it and lowers the count', async () => {
  await open([section('needs_you', [item('rule_proposed'), item('rule_proposed', { memoryIds: ['b'] })])]);
  result.sections = [section('needs_you', [item('rule_proposed', { memoryIds: ['b'] })])];
  await press('Approve');
  expect(calls('rules.approve')).toEqual([{ id: 'a' }]);
  expect(opts.onCount).toHaveBeenLastCalledWith(1);
  expect(opts.onChanged).toHaveBeenCalledTimes(1);
  result.sections = [];
  await press('Reject');
  expect(calls('rules.reject')).toEqual([{ id: 'b' }]);
  expect(text()).toContain('Nothing new');
});

test('undo calls the sweep and refreshes', async () => {
  await open([section('tidied', [item('archived', { count: 2, undo: { sweepId: 'S1' } })])]);
  result.sections = [section('tidied', [item('archived', { count: 2 })])];
  await press('Undo');
  expect(calls('housekeeping.undo')).toEqual([{ sweepId: 'S1' }]);
  expect(opts.onChanged).toHaveBeenCalledTimes(1);
  expect(byText(panel.element, 'button', 'Undo')).toBeNull();
});

test('a failed action shows the error beside its item and keeps the item', async () => {
  await open([section('needs_you', [item('rule_proposed')])], {}, { 'rules.approve': () => { throw new Error('locked'); } });
  await press('Approve');
  expect(panel.element.querySelector('li [role="alert"]')!.textContent).toContain('locked');
  expect(byText(panel.element, 'button', 'Approve')!.hasAttribute('disabled')).toBe(false);
});

test('a failed look says so and can be tried again', async () => {
  let fail = true;
  await open([], {}, { 'catchup.get': () => { if (fail) throw new Error('busy'); return structuredClone(result); } });
  expect(text()).toContain('busy');
  fail = false;
  await press('Retry');
  expect(text()).toContain('Nothing new');
});

test('Done records the shown time', async () => {
  await open([section('learned', [item('written')])]);
  await vi.advanceTimersByTimeAsync(60_000);
  await press('Done');
  expect(calls('catchup.seen')).toEqual([{ until: iso() }]); // the time of the picture, not of the click
  expect(calls('catchup.get')).toHaveLength(2);
});

test('leaving after 4.9 s records nothing, after 5 s records the shown time', async () => {
  await open([section('learned', [item('written')])]);
  panel.shown();
  await vi.advanceTimersByTimeAsync(4900);
  panel.leave();
  expect(calls('catchup.seen')).toEqual([]);
  panel.shown();
  await vi.advanceTimersByTimeAsync(5000);
  panel.leave();
  panel.leave();
  expect(calls('catchup.seen')).toEqual([{ until: iso() }]);
});

test('a 7-day look never records', async () => {
  await open([section('learned', [item('written')])]);
  const range = panel.element.querySelector('select')!;
  range.value = '7';
  range.dispatchEvent(new Event('change'));
  await settle();
  expect(calls('catchup.get').at(-1)).toEqual({ since: iso(7 * DAY) });
  expect(byText(panel.element, 'button', 'Done')).toBeNull();
  panel.shown();
  await vi.advanceTimersByTimeAsync(10_000);
  panel.leave();
  expect(calls('catchup.seen')).toEqual([]);
});

test('read-only disables actions and records nothing, but remembers for the session', async () => {
  await open([section('needs_you', [item('rule_proposed')]), section('tidied', [item('archived', { undo: { sweepId: 'S' } })])], { readOnly: true });
  for (const label of ['Approve', 'Reject', 'Undo']) {
    const b = byText(panel.element, 'button', label) as HTMLButtonElement;
    expect([b.disabled, b.title]).toEqual([true, 'This vault is read-only']);
  }
  await press('Done');
  expect(calls('catchup.seen')).toEqual([]);
  expect(calls('catchup.get').at(-1)).toEqual({ since: iso() });
});

test('an answer overtaken by a newer look is dropped', async () => {
  await open([]);
  const answers: Array<(v: unknown) => void> = [];
  spy = mockBridge({ 'catchup.get': () => new Promise((r) => answers.push(r)), 'brain.titles': { items: [] } });
  const a = panel.refresh(), b = panel.refresh();
  await settle();
  answers[1]({ since: iso(DAY), until: iso(), sections: [] });
  answers[0]({ since: iso(DAY), until: iso(), sections: [section('needs_you', [item('rule_proposed')])] });
  await Promise.all([a, b]);
  expect(text()).toContain('Nothing new');
});

test('looking again with nothing changed leaves the panel, and the focus in it, alone', async () => {
  await open([section('learned', [item('written')])]);
  const b = panel.element.querySelector<HTMLButtonElement>('button.catch-item')!;
  b.focus();
  result.until = iso(-1000);
  await panel.refresh();
  expect(document.activeElement).toBe(b);
});

test('only what was on screen counts as seen', async () => {
  await open([]);
  panel.shown();
  await vi.advanceTimersByTimeAsync(6000);
  panel.hidden(); // a memory is opened instead
  result = { since: iso(2 * DAY), until: iso(-60_000), sections: [section('learned', [item('written')])] };
  await panel.refresh();
  await vi.advanceTimersByTimeAsync(600_000);
  panel.leave();
  expect(calls('catchup.seen')).toEqual([{ until: iso() }]);
});

test('a short look, and a long time in another panel, records nothing', async () => {
  await open([section('learned', [item('written')])]);
  panel.shown();
  await vi.advanceTimersByTimeAsync(1000);
  panel.hidden();
  await vi.advanceTimersByTimeAsync(600_000);
  panel.leave();
  expect(calls('catchup.seen')).toEqual([]);
});

test('news keeps the focus where it is, and the items that did not change', async () => {
  await open([section('needs_you', [item('rule_proposed')]), section('used', [item('recalls', { count: 1, memoryIds: ['b'] })], 1)]);
  const approve = byText(panel.element, 'button', 'Approve')!;
  approve.focus();
  result.sections = [result.sections[0], section('learned', [item('written', { memoryIds: ['c'] })]), section('used', [item('recalls', { count: 2, memoryIds: ['b'] })], 2)];
  await panel.refresh();
  expect([...panel.element.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['Needs you (1)', 'Learned (1)', 'Used (2)']);
  expect(document.activeElement).toBe(approve);
  const name = byText(panel.element, 'button', 'Title b')!;
  name.focus();
  result.sections[2] = section('used', [item('recalls', { count: 3, memoryIds: ['b'] })], 3);
  await panel.refresh();
  expect(text()).toContain('3 recalls. Used most:');
  expect(document.activeElement!.textContent).toBe('Title b');
  expect(opts.onHighlight.mock.calls.at(-1)).toEqual([['b']]);
});

test('an item that goes while it is pointed at lets go of the brain', async () => {
  await open([section('learned', [item('written')])]);
  panel.element.querySelector('.catch-item')!.dispatchEvent(new Event('pointerenter'));
  expect(opts.onHighlight).toHaveBeenLastCalledWith(['a']);
  result.sections = [];
  await panel.refresh();
  expect(opts.onHighlight).toHaveBeenLastCalledWith([]);
});

test('a renamed memory gets its new name', async () => {
  let name = 'Old name';
  await open([section('learned', [item('written')])], {}, { 'brain.titles': () => ({ items: [{ id: 'a', title: name }] }) });
  name = 'New name';
  await panel.refresh();
  expect(text()).toContain('“New name”');
  expect(text()).not.toContain('Old name');
});

test('several archived memories that the brain does not show are plain text, not a button that does nothing', async () => {
  let known = false;
  await open([section('tidied', [item('archived', { memoryIds: ['b', 'c'], count: 2, undo: { sweepId: 'S' } })])], { kindOf: () => (known ? 'lesson' : undefined) });
  expect(text()).toContain('Archived 2 unused memories');
  expect(panel.element.querySelector('button.catch-item')).toBeNull();
  expect(byText(panel.element, 'button', 'Undo')).not.toBeNull();
  known = true; // archived memories are being shown now
  await panel.refresh();
  expect(panel.element.querySelector('button.catch-item')).not.toBeNull();
});
