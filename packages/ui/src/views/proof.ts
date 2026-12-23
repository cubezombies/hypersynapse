import type { Proof, Tally, Verdict } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { alertBox, button, el } from '../text.js';

type Task = Proof['tasks'][number];

export const VERDICTS: Readonly<Record<Verdict, string>> = {
  less: 'Less trouble since', no_help: 'Doesn’t seem to help', unclear: 'No clear change', too_early: 'Too early to say'
};
const TONE: Readonly<Record<Verdict, string>> = { less: 'ok', no_help: 'warn', unclear: '', too_early: '' };
const OUTCOME = { success: 'Went well', partial: 'Went partly well', failure: 'Failed' };
const SHOWN = 40;

const many = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'task' : 'tasks'}`;
export const verdictBadge = (v: Verdict) => el('span', { class: `badge ${TONE[v]}`.trim() }, VERDICTS[v]);
export const troubleWords = ({ tasks, trouble }: Tally) => (tasks ? `trouble in ${trouble.toLocaleString()} of ${many(tasks)}` : 'no tasks yet');

export function day(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
}

export interface ProofOptions {
  open(taskId: string): void;
  /** The user says whether a task is of the lesson's kind. */
  change(taskId: string, belongs: boolean): void;
  /** Tasks the user has just taken out, which can still be put back. */
  out?: ReadonlyMap<string, string>;
  /** Whether the tasks are listed, and who is told when that changes. */
  listed?: boolean;
  onListed?(on: boolean): void;
}

/** One square for each task, oldest first: filled where there was trouble, hollow where there was none. */
function squares(tasks: Task[], total: number, open: (id: string) => void): HTMLElement {
  const newest = tasks.slice(0, SHOWN);
  return el('span', { class: 'proof-squares' },
    ...newest.reverse().map((t) => {
      const says = `${t.trouble ? 'Trouble' : 'Went well'}: ${t.title}, ${day(t.at)}`;
      const b = button('', () => open(t.id), `proof-square${t.trouble ? ' trouble' : ''}`);
      b.setAttribute('aria-label', says);
      b.title = says;
      return b;
    }),
    total > newest.length ? el('span', { class: 'muted' }, `and ${(total - newest.length).toLocaleString()} more`) : null);
}

/** What happened with a lesson's kind of task before it and since. It counts, and never says why. */
export function proofCard(p: Proof, o: ProofOptions): HTMLElement {
  const before = p.tasks.filter((t) => t.when === 'before');
  const since = p.tasks.filter((t) => t.when === 'since' && t.given !== false);
  const row = (label: string, tally: Tally, tasks: Task[]) => el('div', { class: 'proof-row' },
    el('span', { class: 'proof-when' }, label), squares(tasks, tally.tasks, o.open), el('span', { class: 'proof-count' }, troubleWords(tally)));
  const note = (text: string | false) => (text ? el('p', { class: 'muted' }, text) : null);
  const { helpful, unhelpful } = p.votes;
  const counted = p.before.tasks + p.since.tasks > 0;

  const out = [...(o.out ?? [])].filter(([id]) => !p.tasks.some((t) => t.id === id));
  const act = (label: string, id: string, title: string, belongs: boolean) => {
    const b = button(label, () => o.change(id, belongs));
    b.setAttribute('data-task', id);
    b.setAttribute('aria-label', `${label}: ${title}`);
    return b;
  };
  const list = el('ul', { class: 'catch-list proof-tasks', hidden: !o.listed },
    ...out.map(([id, title]) => el('li', {}, el('div', { class: 'catch-item muted' }, el('span', { dir: 'auto' }, title), el('span', { class: 'answer-how' }, 'Not the same kind')), el('div', { class: 'actions' }, act('Undo', id, title, true)))),
    ...p.tasks.map((t) => {
      const open = button('', () => o.open(t.id), 'catch-item');
      const tried = t.triedInVain ? `, ${t.triedInVain} tried in vain` : '';
      const place = t.when === 'taught' ? 'It taught this lesson, so it is not counted' : t.when === 'before' ? 'Before' : t.given === false ? 'Since, without this lesson' : 'Since';
      open.append(el('span', { dir: 'auto' }, t.title), el('span', { class: 'answer-how' }, `${OUTCOME[t.outcome]}${tried} · ${day(t.at)} · ${place}`));
      return el('li', {}, open, t.when === 'taught' ? null : el('div', { class: 'actions' }, act('Not the same kind', t.id, t.title, false)));
    }));
  const label = (on: boolean) => (on ? 'Hide the tasks' : 'Show the tasks');
  const toggle = button(label(!!o.listed), () => {
    list.hidden = !list.hidden;
    toggle.textContent = label(!list.hidden);
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    o.onListed?.(!list.hidden);
  });
  toggle.setAttribute('aria-expanded', String(!!o.listed));

  return el('section', { class: 'proof', 'aria-label': 'Does it help?' },
    el('div', { class: 'proof-head' }, el('h3', {}, 'Does it help?'), verdictBadge(p.verdict)),
    row('Before', p.before, before),
    row('Since', p.since, since),
    note(p.notGiven.tasks > 0 && `Not given in ${p.notGiven.tasks.toLocaleString()} more ${p.notGiven.tasks === 1 ? 'task' : 'tasks'}: trouble in ${p.notGiven.trouble.toLocaleString()}.`),
    note(helpful + unhelpful > 0 && `The app found it helpful ${helpful.toLocaleString()} of ${(helpful + unhelpful).toLocaleString()} times.`),
    note(p.verdict === 'too_early' && 'It takes at least 3 tasks before the lesson and 5 since.'),
    note(p.waiting > 0 && `${many(p.waiting)} still to be looked at while you are away.`),
    note(p.since.tasks > 0 && !p.givenKnown && 'The app has not said which of these tasks were given the lesson, so all are counted.'),
    note(counted && 'This is a count. Something else may have changed too.'),
    p.tasks.length || out.length ? el('div', { class: 'actions' }, toggle) : null,
    list);
}

/** The card of one lesson, kept up to date with what the user says about its tasks. */
export async function mountProof(place: HTMLElement, lessonId: string, o: { open(id: string): void; changed(): void }): Promise<void> {
  const out = new Map<string, string>();
  const error = el('div', {});
  let listed = false;
  let busy = false;
  let proof: Proof;
  const paint = () => place.replaceChildren(proofCard(proof, {
    open: o.open, out, listed, onListed: (on) => { listed = on; },
    change: (taskId, belongs) => void change(taskId, belongs)
  }), error);
  async function change(taskId: string, belongs: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    error.replaceChildren();
    try {
      await api.setTaskMatch({ lessonId, taskId, belongs });
      if (belongs) out.delete(taskId);
      else out.set(taskId, proof.tasks.find((t) => t.id === taskId)?.title ?? '');
      proof = await api.lessonProof({ id: lessonId });
      paint();
      // The button that was pressed is gone: its opposite stands for it.
      [...place.querySelectorAll<HTMLElement>('[data-task]')].find((b) => b.dataset.task === taskId)?.focus();
      o.changed();
    } catch (e) { error.replaceChildren(alertBox(e)); } finally { busy = false; }
  }
  try {
    proof = await api.lessonProof({ id: lessonId });
    paint();
  } catch (e) { place.replaceChildren(alertBox(e)); }
}
