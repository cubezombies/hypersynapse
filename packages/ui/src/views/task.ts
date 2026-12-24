import type { Experience } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { el, button, alertBox } from '../text.js';

const OUTCOMES: Array<[Experience['outcome'], string]> = [['success', 'It was done'], ['partial', 'Only partly, or it was stopped'], ['failure', 'It went wrong']];

/** How a finished task went, for the user to put right. What lessons are judged by depends on it. */
export function taskBlock(id: string, task: Experience, changed: () => void): HTMLElement {
  const status = el('div', { role: 'status', 'aria-live': 'polite' });
  let busy = false;
  const correct = async (change: { outcome?: Experience['outcome']; notFailed?: number[] }) => {
    if (busy) return; // the entries are named by their place, which this may change
    busy = true;
    status.replaceChildren();
    try { await api.correctExperience({ id, ...change }); changed(); } catch (error) { status.replaceChildren(alertBox(error)); } finally { busy = false; }
  };
  const outcome = el('select', { id: 'task-outcome' }, ...OUTCOMES.map(([value, label]) => el('option', { value, selected: value === task.outcome }, label)));
  outcome.addEventListener('change', () => void correct({ outcome: outcome.value as Experience['outcome'] }));
  const failed = task.failed ?? [];
  const slips = task.slips ?? failed.length;
  return el('section', { class: 'task' },
    el('h3', {}, 'How this task went'),
    el('p', { class: 'muted' }, 'If this was recorded wrongly, put it right: it decides what is said about your lessons.'),
    el('div', { class: 'vaults' }, el('label', { for: 'task-outcome' }, 'How it ended'), outcome),
    el('p', {}, slips === 0 ? 'Nothing went wrong on the way.' : `${slips} ${slips === 1 ? 'thing' : 'things'} went wrong on the way${slips > failed.length ? `. The first ${failed.length} are listed:` : ':'}`),
    failed.length ? el('ul', { class: 'task-slips' }, ...failed.map((f, i) => {
      const b = button('Not a slip', () => void correct({ notFailed: [i] }));
      b.setAttribute('aria-label', `Not a slip: ${f.tried}`);
      return el('li', {}, el('div', {}, el('div', { class: 'mono', dir: 'auto' }, f.tried), el('div', { class: 'muted', dir: 'auto' }, f.why)), b);
    })) : null,
    status);
}
