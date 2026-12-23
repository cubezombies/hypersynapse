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
  opts = { onOpen: vi.fn(), onHighlight: vi.fn(), onFly: vi.fn(), onChanged: vi.fn(), onCount: vi.fn(), readOnly: false, reflecting: false, kindOf: () => 'lesson', ...over };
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
  expect(say('lesson_no_help')).toBe('No longer a proven lesson, because it doesn’t seem to help: “Cache first”');
  expect(say('lesson_doubtful')).toBe('This lesson of yours doesn’t seem to help: “Cache first”');
  expect(say('recalls', { count: 52 })).toBe('52 recalls. Used most:');
  expect(say('recalls', { count: 1 })).toBe('1 recall. Used most:');
  expect(say('archived', { count: 30 })).toBe('Archived 30 unused memories');
  expect(say('archived', { count: 1 })).toBe('Archived 1 unused memory');
  expect(say('deleted', { count: 4, memoryIds: [] })).toBe('Deleted 4 long-unused memories');
  expect(say('something_new')).toBe('');
  const two = { memoryIds: ['a', 'b'] };
  expect(say('reflected_lesson')).toBe('New lesson: “Cache first”');
  expect(say('reflected_skill')).toBe('New skill: “Cache first”');
  expect(say('reflected_rule')).toBe('Proposed rule: “Cache first”');
  expect(say('reflected_connection', two)).toBe('Connected: “Cache first” and “Ask”');
  expect(say('reflected_known')).toBe('More support for: “Cache first”');
  expect(say('reflected_merged', two)).toBe('Merged “Ask” into “Cache first”, which says the same');
  expect(say('built_on_wrong', two)).toBe('Built on something wrong: “Cache first”, learned from “Ask”');
  expect(say('built_on_wrong')).toBe('Built on something wrong that is deleted now: “Cache first”');
  expect(say('contradiction', two)).toBe('These two disagree: “Cache first” and “Ask”');
  expect(say('merge_suggested', two)).toBe('Do these say the same? “Cache first” and “Ask”');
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

test('what was built on something wrong is kept or archived', async () => {
  await open([section('needs_you', [item('built_on_wrong', { memoryIds: ['a', 'b'] })])], {}, { 'wrong.resolve': { ok: true } });
  expect(text()).toContain('Built on something wrong: “Title a”, learned from “Title b”');
  await press('Keep');
  await press('Archive');
  expect(calls('wrong.resolve')).toEqual([{ id: 'a', causeId: 'b', keep: true }, { id: 'a', keep: false }]);
  await press('Title b');
  expect(opts.onOpen).toHaveBeenCalledWith('b');
});

test('a lesson of the user that does not seem to help is kept or archived', async () => {
  await open([section('needs_you', [item('lesson_doubtful', { memoryIds: ['a'] })])], {}, { 'lessons.keep': { ok: true }, 'memory.archive': {} });
  await press('Keep');
  await press('Archive');
  expect([calls('lessons.keep'), calls('memory.archive')]).toEqual([[{ id: 'a' }], [{ id: 'a' }]]);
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

// ---- reflection ----------------------------------------------------------------------------------
const found = (type: string, id: string, over: any = {}, sessionId = 'S1') => {
  const { reflection, ...rest } = over;
  return item(type, { ...rest, reflection: { id, sessionId, finder: 'lessons', reason: `Reason ${id}`, sourceIds: ['x', 'y'], canUndo: true, ...reflection } });
};
const undone = { undone: 1, kept: [] };
const rows = () => [...panel.element.querySelectorAll<HTMLElement>('li')];

test('reflected shows what was made and why; one session has one Undo all', async () => {
  await open([section('reflected', [found('reflected_lesson', 'R1'), found('reflected_connection', 'R2', { memoryIds: ['a', 'b'] }), found('reflected_merged', 'R3', { memoryIds: ['a', 'b'] })])], {}, { 'reflection.undo': { undone: 3, kept: [] } });
  expect(panel.element.querySelector('h3')!.textContent).toBe('Reflected (3)');
  expect(rows().map((r) => r.querySelector('.catch-reason')!.textContent)).toEqual(['Reason R1', 'Reason R2', 'Reason R3']);
  expect([...panel.element.querySelectorAll('button')].filter((b) => b.textContent === 'Undo all')).toHaveLength(1);
  expect(panel.element.querySelector('.catch-session time')).toBeNull();
  result.sections = [];
  await press('Undo all');
  expect(calls('reflection.undo')).toEqual([{ sessionId: 'S1' }]);
  expect(opts.onChanged).toHaveBeenCalledTimes(1);
  expect(text()).toContain('Nothing new');
});

test('two sessions make two groups, each with its time and its own button', async () => {
  await open([section('reflected', [found('reflected_lesson', 'R1', {}, 'S2'), found('reflected_skill', 'R2', { at: iso(3 * 3_600_000) }), found('reflected_known', 'R3', { at: iso(4 * 3_600_000) })])], {}, { 'reflection.undo': undone });
  const groups = [...panel.element.querySelectorAll<HTMLElement>('.catch-session')];
  expect(groups.map((g) => g.querySelectorAll('li').length)).toEqual([1, 2]);
  expect(groups.map((g) => g.querySelector('time')!.getAttribute('datetime'))).toEqual([iso(), iso(3 * 3_600_000)]);
  const buttons = groups.map((g) => byText(g, 'button', 'Undo all')!);
  expect(buttons[0].getAttribute('aria-label')).toMatch(/^Undo all from \S+ \d/);
  buttons[1].click();
  await settle();
  expect(calls('reflection.undo')).toEqual([{ sessionId: 'S1' }]);
});

test('pointing at what was reflected lights up its sources too, and a click flies to them all', async () => {
  await open([section('reflected', [found('reflected_lesson', 'R1'), found('reflected_connection', 'R2', { memoryIds: ['a', 'b'], reflection: { sourceIds: ['a', 'b'] } })])]);
  const [lesson, pair] = [...panel.element.querySelectorAll<HTMLButtonElement>('button.catch-item')];
  lesson.dispatchEvent(new Event('pointerenter'));
  expect(opts.onHighlight).toHaveBeenLastCalledWith(['a', 'x', 'y']);
  lesson.click();
  expect(opts.onFly).toHaveBeenLastCalledWith(['a', 'x', 'y']);
  expect(opts.onOpen).toHaveBeenLastCalledWith('a');
  pair.click();
  expect(opts.onFly).toHaveBeenLastCalledWith(['a', 'b']);
  expect(opts.onOpen).toHaveBeenCalledTimes(1);
  byText(panel.element, 'button', 'Title b')!.click(); // each of the two can be read
  expect(opts.onOpen).toHaveBeenLastCalledWith('b');
});

test.each([['edited', 'Kept: you edited it since.'], ['confirmed', 'Kept: you confirmed it since.'], ['proven', 'Kept: it has proved itself since.'], ['taught', 'Kept: the app has learned it again since.']])('undo leaves what is %s alone and says so', async (why, words) => {
  await open([section('reflected', [found('reflected_lesson', 'R1')])], {}, { 'reflection.undo': { undone: 0, kept: [{ reflectionId: 'R1', why }] } });
  result.sections = [section('reflected', [found('reflected_lesson', 'R1', { reflection: { canUndo: false } })])];
  await press('Undo');
  expect(calls('reflection.undo')).toEqual([{ reflectionId: 'R1' }]);
  expect(rows()[0].textContent).toContain(words);
  expect(byText(panel.element, 'button', 'Undo')).toBeNull();
  expect(byText(panel.element, 'button', 'Undo all')).toBeNull(); // nothing left to take back
  await panel.refresh();
  expect(rows()[0].textContent).toContain(words);
});

test('a contradiction offers both, and neither', async () => {
  const pair = (id: string) => found('contradiction', id, { memoryIds: ['a', 'b'] });
  await open([section('needs_you', [pair('R1')])], {}, { 'reflection.resolve': { ok: true } });
  expect(text()).toContain('These two disagree: “Title a” and “Title b”');
  expect(text()).toContain('Reason R1');
  await press('Keep “Title a”');
  await press('Keep “Title b”');
  await press('Both are right');
  expect(calls('reflection.resolve')).toEqual([{ reflectionId: 'R1', keep: 'a' }, { reflectionId: 'R1', keep: 'b' }, { reflectionId: 'R1', keep: 'both' }]);
  expect(byText(panel.element, 'button', 'Undo')).toBeNull();
});

test('a suggested merge keeps the one it names, or both', async () => {
  await open([section('needs_you', [found('merge_suggested', 'R1', { memoryIds: ['a', 'b'], reflection: { keep: 'b' } })])], {}, { 'reflection.resolve': { ok: true } });
  await press('Merge, keep “Title b”');
  await press('Keep both');
  expect(calls('reflection.resolve')).toEqual([{ reflectionId: 'R1', keep: 'b' }, { reflectionId: 'R1', keep: 'both' }]);
});

test('a read-only vault settles and undoes nothing', async () => {
  await open([section('needs_you', [found('contradiction', 'R1', { memoryIds: ['a', 'b'] }), found('merge_suggested', 'R2', { memoryIds: ['a', 'b'], reflection: { keep: 'a' } })]), section('reflected', [found('reflected_lesson', 'R3')])], { readOnly: true });
  for (const label of ['Keep “Title a”', 'Both are right', 'Merge, keep “Title a”', 'Keep both', 'Undo', 'Undo all']) expect((byText(panel.element, 'button', label) as HTMLButtonElement).disabled).toBe(true);
});

test('the focus stays on an undo while news comes in', async () => {
  await open([section('reflected', [found('reflected_lesson', 'R1')])]);
  const undo = byText(panel.element, 'button', 'Undo')!;
  undo.focus();
  result.sections = [section('reflected', [found('reflected_skill', 'R2', { memoryIds: ['b'] }), found('reflected_lesson', 'R1')])];
  await panel.refresh();
  expect(document.activeElement).toBe(undo);
});

test('titles and reasons are text, whatever they hold', async () => {
  const nasty = '<img src=x onerror="alert(1)">';
  await open([section('needs_you', [found('contradiction', 'R1', { memoryIds: ['a', 'b'], reflection: { reason: nasty } })]), section('reflected', [found('reflected_connection', 'R2', { memoryIds: ['a', 'b'], reflection: { reason: 'שלום' } })])], {},
    { 'brain.titles': (p: any) => ({ items: p.ids.map((id: string) => ({ id, title: id === 'a' ? nasty : 'مرحبا' })) }) });
  expect(panel.element.querySelector('img')).toBeNull();
  expect(text()).toContain(`Keep “${nasty}”`);
  for (const node of panel.element.querySelectorAll('.catch-item, .catch-reason, .catch-name')) expect(node.getAttribute('dir')).toBe('auto');
});

const status = (over: any = {}) => ({ enabled: true, running: false, today: 1, perDay: 10, sessionId: null, ...over });

test('while it runs the panel says so once, and Stop ends it', async () => {
  let now = status();
  await open([], { reflecting: true }, { 'reflection.status': () => now, 'reflection.stop': () => { now = status(); return { stopped: true }; } });
  const said = panel.element.querySelector('.catch-now [role="status"]')!;
  await panel.look();
  expect(said.textContent).toBe('');
  expect(byText(panel.element, 'button', 'Stop')!.hidden).toBe(true);
  now = status({ running: true, sessionId: 'S1' });
  await panel.look();
  expect(said.textContent).toBe('Reflecting now');
  expect(byText(panel.element, 'button', 'Stop')!.hidden).toBe(false);
  const changes = vi.fn();
  const watch = new MutationObserver(changes);
  watch.observe(said, { childList: true, characterData: true, subtree: true });
  await panel.look();
  await panel.look();
  await settle();
  expect(changes).not.toHaveBeenCalled(); // a screen reader hears it once
  await press('Stop');
  expect(calls('reflection.stop')).toEqual([{}]);
  expect(said.textContent).toBe('');
  expect(byText(panel.element, 'button', 'Stop')!.hidden).toBe(true);
  watch.disconnect();
});

test('it is gone one look after the end, and one failed look changes nothing', async () => {
  let answer: any = status({ running: true });
  await open([], { reflecting: true }, { 'reflection.status': () => { if (!answer) throw new Error('busy'); return answer; } });
  await panel.look();
  answer = null;
  await panel.look();
  expect(text()).toContain('Reflecting now');
  answer = status();
  await panel.look();
  expect(text()).not.toContain('Reflecting now');
});

test('a service without reflection is never asked about it', async () => {
  await open([]);
  await panel.look();
  expect(calls('reflection.status')).toEqual([]);
});
