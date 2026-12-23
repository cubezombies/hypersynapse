// @vitest-environment jsdom
import { test, expect, vi } from 'vitest';
import { renderAnswer } from '../src/views/answer.js';
import { byText, mockBridge } from './fixtures.js';

const item = (id: string, over: any = {}) => ({ id, role: 'memory', how: 'words', title: `Title ${id}`, kind: 'knowledge', status: 'active', changedSince: false, ...over });
const on = () => ({ open: vi.fn(), close: vi.fn() });
async function show(items: any, over: any = {}) {
  mockBridge({ 'recall.explain': typeof items === 'function' ? items : { at: '2026-12-20T10:00:00.000Z', items }, ...over });
  const box = document.createElement('div');
  const actions = on();
  return { box, actions, result: await renderAnswer(box, 'R1', actions) };
}
const rows = (box: HTMLElement) => [...box.querySelectorAll('li')].map((l) => l.textContent);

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
  expect(second.textContent).toBe('A deleted memorySame words');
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
