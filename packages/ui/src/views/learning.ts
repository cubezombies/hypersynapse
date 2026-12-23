import type { ResultOf, Tally, Verdict } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { alertBox, button, el } from '../text.js';
import { troubleWords, verdictBadge } from './proof.js';

type Overview = ResultOf<'lessons.overview'>;
type Item = Overview['items'][number];

/** The clearest first. */
const ORDER: readonly Verdict[] = ['less', 'no_help', 'unclear', 'too_early'];
const PART: Readonly<Record<Verdict, (n: number) => string>> = {
  less: (n) => `${n} with less trouble since`,
  no_help: (n) => `${n} that ${n === 1 ? 'doesn’t' : 'don’t'} seem to help`,
  unclear: (n) => `${n} with no clear change`,
  too_early: (n) => `${n} too early to say`
};
const MISSING: Readonly<Record<Overview['missing'][number], string>> = {
  tasks: 'This app has not recorded a finished task yet.',
  lessons: 'No lessons yet. They come from finished tasks.',
  off: 'Tasks are matched to lessons while you are away. That is switched off in Settings.',
  reflection: 'Tasks are matched to lessons while you are away. That has not happened yet.'
};

/** "6 lessons: 2 with less trouble since, 1 with no clear change, 3 too early to say." */
export function summary({ items, counts }: Overview): string {
  const parts = ORDER.filter((v) => counts[v]).map((v) => PART[v](counts[v]));
  return `${items.length.toLocaleString()} ${items.length === 1 ? 'lesson' : 'lessons'}: ${parts.join(', ')}.`;
}

function bar(label: string, tally: Tally): HTMLElement {
  const full = el('span', {});
  full.style.width = `${tally.tasks ? (100 * tally.trouble) / tally.tasks : 0}%`;
  return el('div', { class: 'learn-bar' }, el('span', { class: 'proof-when' }, label), el('span', { class: 'learn-track', 'aria-hidden': 'true' }, full), el('span', { class: 'proof-count' }, troubleWords(tally)));
}

function row(i: Item, open: (id: string) => void): HTMLElement {
  const title = button(i.title, () => open(i.lessonId), 'link learn-title');
  title.setAttribute('dir', 'auto');
  return el('li', {},
    el('div', { class: 'learn-head' }, title, i.proven ? el('span', { class: 'badge' }, 'proven lesson') : null, verdictBadge(i.verdict)),
    // Too few to compare: no bars that would look like a comparison.
    ...(i.verdict === 'too_early'
      ? [el('p', { class: 'muted' }, `${i.before.tasks.toLocaleString()} ${i.before.tasks === 1 ? 'task' : 'tasks'} before, ${i.since.tasks.toLocaleString()} since`)]
      : [bar('Before', i.before), bar('Since', i.since)]));
}

/** Every lesson in use and whether its kind of task went better since. */
export async function renderLearning(box: HTMLElement, o: { open(id: string): void }): Promise<void> {
  box.replaceChildren(el('h2', {}, 'Learning'), el('p', { class: 'muted', 'aria-live': 'polite' }, 'Loading…'));
  let found: Overview;
  try { found = await api.learningOverview({}); } catch (error) { box.replaceChildren(el('h2', {}, 'Learning'), alertBox(error)); return; }
  const items = [...found.items].sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict) || b.since.tasks + b.before.tasks - a.since.tasks - a.before.tasks);
  // One thing at a time: tasks first, then lessons, then matching. Switched off is always said.
  const first = found.missing.find((m) => m === 'tasks') ?? found.missing.find((m) => m === 'lessons');
  const missing = found.missing.filter((m) => m === 'off' || m === (first ?? 'reflection'));
  box.replaceChildren(el('h2', {}, 'Learning'),
    ...(items.length ? [el('p', { class: 'learn-summary' }, summary(found))] : []),
    ...missing.map((m) => el('p', { class: 'muted' }, MISSING[m])),
    ...(items.some((i) => i.verdict !== 'too_early') ? [el('p', { class: 'muted' }, 'These are counts of the same kind of task before each lesson and since. Something else may have changed too.')] : []),
    ...(items.length ? [el('ul', { class: 'learn-list' }, ...items.map((i) => row(i, o.open)))] : []));
}
