// @vitest-environment jsdom
import { test, expect, vi, beforeEach } from 'vitest';
import { day, mountProof, proofCard, VERDICTS } from '../src/views/proof.js';
import { byText, flush, mockBridge } from './fixtures.js';

const AT = '2026-12-03T10:00:00.000Z';
let n = 0;
const task = (when: 'before' | 'since' | 'taught', trouble: boolean, over: any = {}) => ({ id: `t${n += 1}`, title: `Task ${n}`, at: AT, when, given: when === 'since' ? true : null, outcome: trouble ? 'failure' : 'success', triedInVain: 0, trouble, by: 'model', ...over });
const tally = (ts: any[]) => ({ tasks: ts.length, trouble: ts.filter((t) => t.trouble).length });
/** Newest first, as the service lists them. */
function proof(tasks: any[], over: any = {}): any {
  return { lessonId: 'L', verdict: 'unclear', before: tally(tasks.filter((t) => t.when === 'before')), since: tally(tasks.filter((t) => t.when === 'since' && t.given !== false)),
    notGiven: tally(tasks.filter((t) => t.given === false)), givenKnown: true, votes: { helpful: 0, unhelpful: 0 }, waiting: 0, tasks, ...over };
}
const some = (when: any, count: number, bad: number) => Array.from({ length: count }, (_, i) => task(when, i < bad));
const on = () => ({ open: vi.fn(), change: vi.fn() });
const squares = (node: ParentNode, row = 0) => [...node.querySelectorAll('.proof-row')[row].querySelectorAll<HTMLButtonElement>('.proof-square')];
beforeEach(() => { n = 0; });

test('the four verdicts, and the counts in words', () => {
  expect(VERDICTS).toEqual({ too_early: 'Too early to say', less: 'Less trouble since', unclear: 'No clear change', no_help: 'Doesn’t seem to help' });
  const p = proof([...some('since', 11, 1), ...some('since', 2, 1).map((t) => ({ ...t, given: false })), ...some('before', 4, 3)], { verdict: 'less', votes: { helpful: 5, unhelpful: 1 } });
  const text = proofCard(p, on()).textContent!;
  for (const line of ['Less trouble since', 'trouble in 3 of 4 tasks', 'trouble in 1 of 11 tasks', 'The app found it helpful 5 of 6 times.', 'This is a count. Something else may have changed too.', 'Not given in 2 more tasks: trouble in 1.']) expect(text).toContain(line);
  expect(text).not.toContain('It takes at least');
  expect(text).not.toContain('has not said');
});

test('a square is a button for each task, oldest first, that says how it went', () => {
  const o = on();
  const card = proofCard(proof([task('since', false, { title: 'Newer' }), task('since', true, { title: 'Older' }), task('taught', true)]), o);
  const [older, newer] = squares(card, 1);
  expect(squares(card, 1)).toHaveLength(2);
  expect(older.getAttribute('aria-label')).toBe(`Trouble: Older, ${day(AT)}`);
  expect(newer.getAttribute('aria-label')).toBe(`Went well: Newer, ${day(AT)}`);
  expect([older, newer].map((b) => b.classList.contains('trouble'))).toEqual([true, false]);
  newer.click();
  expect(o.open).toHaveBeenCalledWith('t1');
  expect(card.textContent).toContain('no tasks yet');
});

test('forty squares, then how many more', () => {
  const card = proofCard(proof(some('since', 52, 0)), on());
  expect(squares(card, 1)).toHaveLength(40);
  expect(squares(card, 1).at(-1)!.title).toContain('Task 1,');
  expect(card.textContent).toContain('and 12 more');
});

test('what is not known yet is said', () => {
  const text = proofCard(proof(some('since', 1, 0), { verdict: 'too_early', givenKnown: false, waiting: 3 }), on()).textContent!;
  expect(text).toContain('It takes at least 3 tasks before the lesson and 5 since.');
  expect(text).toContain('3 tasks still to be looked at while you are away.');
  expect(text).toContain('The app has not said which of these tasks were given the lesson, so all are counted.');
  const none = proofCard(proof([], { verdict: 'too_early' }), on());
  expect(none.textContent).not.toContain('This is a count');
  expect(byText(none, 'button', 'Show the tasks')).toBeNull();
});

test('the tasks can be listed, with how each ended', () => {
  const o = on();
  const card = proofCard(proof([task('since', true, { outcome: 'success', triedInVain: 2 }), task('since', false, { given: false }), task('taught', true), task('before', true, { outcome: 'partial' })]), o);
  const list = card.querySelector<HTMLElement>('.proof-tasks')!;
  expect(list.hidden).toBe(true);
  const show = byText(card, 'button', 'Show the tasks')!;
  show.click();
  expect([list.hidden, show.textContent, show.getAttribute('aria-expanded')]).toEqual([false, 'Hide the tasks', 'true']);
  const d = day(AT);
  expect([...list.querySelectorAll('.answer-how')].map((s) => s.textContent)).toEqual([`Went well, 2 tried in vain · ${d} · Since`, `Went well · ${d} · Since, without this lesson`,
    `Failed · ${d} · It taught this lesson, so it is not counted`, `Went partly well · ${d} · Before`]);
  expect([...list.querySelectorAll('li')].map((li) => !!byText(li, 'button', 'Not the same kind'))).toEqual([true, true, false, true]);
  list.querySelector<HTMLButtonElement>('.catch-item')!.click();
  expect(o.open).toHaveBeenCalledWith('t1');
});

test('a task taken out can be put back, and the counts follow', async () => {
  const all = [...some('since', 2, 1), ...some('before', 1, 1)];
  const gone = new Set<string>();
  const spy = mockBridge({ 'lessons.proof': () => proof(all.filter((t) => !gone.has(t.id))), 'lessons.setMatch': (p: any) => { if (p.belongs) gone.delete(p.taskId); else gone.add(p.taskId); return { ok: true }; } });
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  const changed = vi.fn();
  await mountProof(place, 'L', { open: vi.fn(), changed });
  byText(place, 'button', 'Show the tasks')!.click();
  byText(place, 'button', 'Not the same kind')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('lessons.setMatch', { lessonId: 'L', taskId: 't1', belongs: false });
  expect(place.textContent).toContain('trouble in 0 of 1 task');
  expect(place.querySelector<HTMLElement>('.proof-tasks')!.hidden).toBe(false);
  const undo = byText(place, 'button', 'Undo')!;
  expect(document.activeElement).toBe(undo);
  expect(undo.getAttribute('aria-label')).toBe('Undo: Task 1');
  undo.click();
  await flush(); await flush();
  expect(place.textContent).toContain('trouble in 1 of 2 tasks');
  expect(byText(place, 'button', 'Undo')).toBeNull();
  expect(changed).toHaveBeenCalledTimes(2);
});

test('a failure is told and changes nothing', async () => {
  mockBridge({ 'lessons.proof': proof(some('since', 1, 0)), 'lessons.setMatch': () => { throw new Error('read-only'); } });
  const place = document.createElement('div');
  await mountProof(place, 'L', { open: vi.fn(), changed: vi.fn() });
  byText(place, 'button', 'Show the tasks')!.click();
  byText(place, 'button', 'Not the same kind')!.click();
  await flush(); await flush();
  expect(place.querySelector('[role="alert"]')!.textContent).toContain('read-only');
  expect(squares(place, 1)).toHaveLength(1);
});
