// @vitest-environment jsdom
import { test, expect, vi } from 'vitest';
import { renderLearning } from '../src/views/learning.js';
import { byText, mockBridge } from './fixtures.js';

const item = (title: string, verdict: string, before = [4, 3], since = [11, 1], over: any = {}) => ({ lessonId: `id ${title}`, title, verdict, before: { tasks: before[0], trouble: before[1] }, since: { tasks: since[0], trouble: since[1] },
  notGiven: { tasks: 0, trouble: 0 }, givenKnown: true, votes: { helpful: 0, unhelpful: 0 }, waiting: 0, proven: false, trusted: false, ...over });
async function show(items: any[], missing: string[] = []) {
  const counts = { too_early: 0, less: 0, unclear: 0, no_help: 0 } as Record<string, number>;
  for (const i of items) counts[i.verdict] += 1;
  mockBridge({ 'lessons.overview': { items, counts, missing } });
  const box = document.createElement('div');
  const open = vi.fn();
  await renderLearning(box, { open });
  return { box, open };
}

test('one line above the lessons, the clearest first', async () => {
  const { box, open } = await show([item('e1', 'too_early', [1, 1], [0, 0]), item('u', 'unclear'), item('l1', 'less'), item('e2', 'too_early'), item('l2', 'less', [9, 8], [20, 1], { proven: true }), item('e3', 'too_early')]);
  expect(box.querySelector('.learn-summary')!.textContent).toBe('6 lessons: 2 with less trouble since, 1 with no clear change, 3 too early to say.');
  expect([...box.querySelectorAll('.learn-title')].map((b) => b.textContent)).toEqual(['l2', 'l1', 'u', 'e2', 'e3', 'e1']);
  const [first] = box.querySelectorAll('li');
  expect(first.textContent).toBe('l2proven lessonLess trouble sinceBeforetrouble in 8 of 9 tasksSincetrouble in 1 of 20 tasks');
  expect([...first.querySelectorAll<HTMLElement>('.learn-track > span')].map((s) => Math.round(parseFloat(s.style.width)))).toEqual([89, 5]);
  const last = [...box.querySelectorAll('li')].at(-1)!;
  expect(last.textContent).toBe('e1Too early to say1 task before, 0 since');
  byText(box, 'button', 'l2')!.click();
  expect(open).toHaveBeenCalledWith('id l2');
});

test('one that does not help is named so', async () => {
  const { box } = await show([item('a', 'no_help')]);
  expect(box.querySelector('.learn-summary')!.textContent).toBe('1 lesson: 1 that doesn’t seem to help.');
  expect(box.textContent).toContain('Something else may have changed too.');
});

test('what is missing', async () => {
  const text = async (items: any[], missing: string[]) => (await show(items, missing)).box.textContent;
  expect(await text([], ['tasks', 'reflection', 'lessons'])).toBe('LearningThis app has not recorded a finished task yet.');
  expect(await text([], ['tasks', 'off', 'lessons'])).toContain('Tasks are matched to lessons while you are away. That is switched off in Settings.');
  expect(await text([], ['reflection', 'lessons'])).toBe('LearningNo lessons yet. They come from finished tasks.');
  expect(await text([item('a', 'too_early')], ['reflection'])).toContain('That has not happened yet.');
});

test('an error is told', async () => {
  mockBridge({});
  const box = document.createElement('div');
  await renderLearning(box, { open: vi.fn() });
  expect(box.querySelector('[role="alert"]')).toBeTruthy();
});
