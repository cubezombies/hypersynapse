import type { RecallRecordItem } from '@hypersynapse/protocol';
import { SETTING_DEFAULTS } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { KIND_WORD } from '../brain/kinds.js';
import { wrongControl } from './wrong.js';
import { alertBox, button, el, errorText, fmtDate } from '../text.js';

export interface AnswerActions {
  open(id: string): void;
  /** A memory was called wrong, or that was taken back. */
  changed(): void;
  close(): void;
}

const HOW: Record<Exclude<RecallRecordItem['how'], 'with'>, string> = {
  always: 'Always included', meaning: 'Same meaning', words: 'Same words', both: 'Same meaning and words', app: 'Added by the app'
};
/** Some hosts drop error codes on the way, so the words count too. */
const forgotten = (error: unknown) => (error as { code?: number })?.code === 1003 || /nothing is known about this answer/i.test(errorText(error));

/** What one answer was given, as a list. Returns the memories that are still here, or null when nothing is known about it. */
export async function renderAnswer(container: HTMLElement, recallId: string, on: AnswerActions): Promise<{ ids: string[] } | null> {
  const box = el('div', { class: 'answer' });
  container.replaceChildren(button('Close', on.close, 'back'), el('h2', {}, 'What the app had in mind'), box);
  let found: Awaited<ReturnType<typeof api.explainRecall>>;
  try {
    found = await api.explainRecall({ recallId });
  } catch (error) {
    box.replaceChildren(forgotten(error) ? el('p', {}, `HyperSynapse no longer knows what was behind this answer. ${await kept()}`) : alertBox(error));
    return null;
  }
  const when = el('p', { class: 'muted' }, el('time', { datetime: found.at }, fmtDate(found.at)));
  if (!found.items.length) {
    box.replaceChildren(when, el('p', {}, 'The app had no memory in mind for this answer.'));
    return { ids: [] };
  }
  const titles = new Map(found.items.flatMap((i) => (i.title === null ? [] : [[i.id, i.title] as const])));
  const others = [...new Set(found.items.flatMap((i) => (i.via && !titles.has(i.via) ? [i.via] : [])))];
  // Only for the words "Comes with": the list stands without them.
  if (others.length) await api.brainTitles({ ids: others }).then((r) => { for (const i of r.items) titles.set(i.id, i.title); }, () => {});
  const how = (i: (typeof found.items)[number]) => {
    if (i.how !== 'with') return [HOW[i.how]];
    const via = i.via && titles.get(i.via);
    return via ? ['Comes with ', el('em', { dir: 'auto' }, via)] : ['Comes with another memory'];
  };
  box.replaceChildren(when, el('p', { class: 'muted' }, 'These memories were given to the model. It may not have used them all.'),
    el('ul', { class: 'catch-list' }, ...found.items.map((i) => {
      const about = el('span', { class: 'answer-how' }, ...(i.kind ? [`${KIND_WORD[i.kind]} · `] : []), ...how(i));
      const notes = [i.changedSince && 'Changed since', i.status && i.status !== 'active' && i.status].filter((n): n is string => !!n).map((n) => el('span', { class: 'badge' }, n));
      if (i.title === null) return el('li', {}, el('div', { class: 'catch-item muted' }, 'A deleted memory', about));
      const row = button('', () => on.open(i.id), 'catch-item');
      row.append(el('span', { dir: 'auto' }, i.title), about, ...notes);
      const wrong = wrongControl(i.id, { changed: on.changed, stays: true, label: `This is wrong: ${i.title}` });
      return el('li', {}, row, el('div', { class: 'actions' }, wrong.open), wrong.place);
    })));
  return { ids: found.items.flatMap((i) => (i.title === null ? [] : [i.id])) };
}

/** How long the vault remembers, from its settings. */
async function kept(): Promise<string> {
  const days = await api.settings({}).then((s) => Number(s.items.find((i) => i.key === 'answers.keepDays')?.value ?? SETTING_DEFAULTS['answers.keepDays']), () => null);
  if (days === null) return '';
  return days === 0 ? 'It is set not to keep that.' : `It keeps that for ${days === 1 ? '1 day' : `${days.toLocaleString()} days`}.`;
}
