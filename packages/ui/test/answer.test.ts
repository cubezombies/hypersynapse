// @vitest-environment jsdom
import { test, expect, vi } from 'vitest';
import { renderAnswer } from '../src/views/answer.js';
import { byText, flush, mem, mockBridge, type } from './fixtures.js';
import { heldWords } from '../src/views/wrong.js';

const item = (id: string, over: any = {}) => ({ id, role: 'memory', how: 'words', title: `Title ${id}`, kind: 'knowledge', status: 'active', changedSince: false, ...over });
const on = () => ({ open: vi.fn(), close: vi.fn(), changed: vi.fn() });
async function show(items: any, over: any = {}) {
  mockBridge({ 'recall.explain': typeof items === 'function' ? items : { at: '2026-12-20T10:00:00.000Z', items }, ...over });
  const box = document.createElement('div');
  const actions = on();
  return { box, actions, result: await renderAnswer(box, 'R1', actions) };
}
const rows = (box: HTMLElement) => [...box.querySelectorAll('li')].map((l) => l.querySelector('.catch-item')!.textContent);

test('each memory with its kind and how it was found', async () => {
  const { box, result } = await show([
    item('a', { role: 'rule', how: 'always', kind: 'rule' }), item('b', { how: 'meaning' }), item('c'), item('d', { how: 'both' }), item('e', { how: 'app', kind: 'episode' }),
    item('f', { how: 'with', via: 'c' }), item('g', { how: 'with', via: 'far' }), item('h', { how: 'with', via: 'gone' }), item('i', { changedSince: true, status: 'archived' })
  ], { 'brain.titles': { items: [{ id: 'far', title: 'A far one' }] } });
  const text = box.textContent!;
  expect(box.querySelector('h2')!.textContent).toBe('What the app had in mind');
  expect(text.indexOf(new Date('2026-12-20T10:00:00.000Z').toLocaleString())).toBeGreaterThan(0);
  expect(text).toContain('These memories were given to the model. It may not have used them all.');
  expect(rows(box)).toEqual(['Title arule · Always included', 'Title bknowledge · Same meaning', 'Title cknowledge · Same words', 'Title dknowledge · Same meaning and words',
    'Title eexperience · Added by the app', 'Title fknowledge · Comes with Title c', 'Title gknowledge · Comes with A far one', 'Title hknowledge · Comes with another memory',
    'Title iknowledge · Same wordsChanged sincearchived']);
  expect(result!.ids).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
});

test('a click opens the memory; a deleted one cannot be clicked', async () => {
  const { box, actions, result } = await show([item('a'), item('b', { title: null, kind: null, status: null })]);
  expect(result!.ids).toEqual(['a']);
  const [first, second] = box.querySelectorAll('li');
  first.querySelector('button')!.click();
  expect(actions.open).toHaveBeenCalledWith('a');
  expect(second.querySelector('.catch-item')!.textContent).toBe('A deleted memorySame words');
  expect(second.querySelector('button')).toBeNull();
  byText(box, 'button', 'Close')!.click();
  expect(actions.close).toHaveBeenCalled();
});

test('an answer that had nothing in mind', async () => {
  const { box, result } = await show([]);
  expect(box.textContent).toContain('The app had no memory in mind for this answer.');
  expect(result).toEqual({ ids: [] });
});

test.each([[90, 'It keeps that for 90 days.'], [1, 'It keeps that for 1 day.'], [0, 'It is set not to keep that.']])('an answer that is forgotten, kept for %s days', async (days, words) => {
  // Without a code, as some hosts pass it on.
  const { box, result } = await show(() => { throw new Error("Error invoking remote method 'vault': nothing is known about this answer any more"); }, { 'settings.get': { items: [{ key: 'answers.keepDays', value: days, source: 'user' }] } });
  expect(box.textContent).toContain(`HyperSynapse no longer knows what was behind this answer. ${words}`);
  expect(box.querySelector('.alert')).toBeNull();
  expect(result).toBeNull();
});

test('another failure is told as it is', async () => {
  const { box, result } = await show(() => { throw new Error('the service stopped'); });
  expect(box.querySelector('.alert')!.textContent).toContain('the service stopped');
  expect(result).toBeNull();
});

test('text from a memory is never read as HTML', async () => {
  const { box } = await show([item('a', { title: '<img src=x onerror=alert(1)>' }), item('b', { how: 'with', via: 'a' })]);
  expect(box.querySelector('img')).toBeNull();
});

test('a memory can be corrected right there, and that can be taken back', async () => {
  const mark = vi.fn(() => ({ held: 3, listed: 0 }));
  const undo = vi.fn(() => ({ released: 3, restored: true }));
  const { box, actions } = await show([item('a')], { 'memory.get': { ...mem, id: 'a', title: 'Title a', body: 'old' }, 'wrong.mark': mark, 'wrong.undo': undo });
  document.body.replaceChildren(box);
  byText(box, 'button', 'This is wrong')!.click();
  await flush();
  const text = box.querySelector('textarea')!;
  expect(text.value).toBe('old');
  type(text, 'new');
  byText(box, 'button', 'Correct it')!.click();
  await flush();
  expect(mark).toHaveBeenCalledWith({ id: 'a', title: 'Title a', body: 'new' });
  expect(box.querySelector('[role=status]')!.textContent).toContain('3 things were learned from this. The app leaves them out until you have looked at them.');
  expect(actions.changed).toHaveBeenCalledTimes(1);
  byText(box, 'button', 'Undo')!.click();
  await flush();
  expect(undo).toHaveBeenCalledWith({ id: 'a' });
  expect(actions.changed).toHaveBeenCalledTimes(2);
  expect(byText(box, 'button', 'This is wrong')!.hidden).toBe(false);
  expect(box.querySelector('[role=status]')).toBeNull();
});

test('it can be archived instead; a refusal is told and changes nothing', async () => {
  let refuse = true;
  const mark = vi.fn(() => { if (refuse) throw new Error('read-only'); return { held: 0, listed: 0 }; });
  const { box, actions } = await show([item('a')], { 'memory.get': { ...mem, id: 'a' }, 'wrong.mark': mark });
  byText(box, 'button', 'This is wrong')!.click();
  await flush();
  byText(box, 'button', 'Archive it')!.click();
  await flush();
  expect(box.querySelector('.alert')!.textContent).toContain('read-only');
  expect(actions.changed).not.toHaveBeenCalled();
  refuse = false;
  byText(box, 'button', 'Archive it')!.click();
  await flush();
  expect(mark).toHaveBeenLastCalledWith({ id: 'a', archive: true });
  expect(box.textContent).toContain('Nothing was learned from this.');
});

test('one and many are told in their own words', () => {
  expect(heldWords(1, 0)).toBe('1 thing was learned from this. The app leaves it out until you have looked at it. Catch up lists it.');
  expect(heldWords(2, 1)).toBe('2 things were learned from this. The app leaves them out until you have looked at them. Another 1 that you confirmed stays in use. Catch up lists them all.');
  expect(heldWords(0, 1)).toBe('1 thing was learned from this. You confirmed it, so it stays in use. Catch up lists it.');
});
