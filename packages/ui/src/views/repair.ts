import type { RepairSummary, ResultOf } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { alertBox, button, el } from '../text.js';

type Health = ResultOf<'health.status'>;

const memories = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'memory' : 'memories'}`;

/** A day in words that fit into a sentence: `today`, `yesterday`, or `on 22 December`. */
export function dayWords(at: Date, now = new Date()): string {
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const ago = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  return ago === 0 ? 'today' : ago === 1 ? 'yesterday' : `on ${dateWords(at, now)}`;
}
const dateWords = (d: Date, now = new Date()) =>
  d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
const timeWords = (d: Date) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The day in a backup's name, which is in UTC. */
function backupDay(file: string): string {
  const t = /-(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.db$/.exec(file);
  return t ? ` of ${dateWords(new Date(Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +t[6])))}` : '';
}

let cards = 0;
function note(heading: string, ...inside: Array<Node | null>): HTMLElement {
  const id = `health-note-${++cards}`;
  return el('section', { class: 'health-note', 'aria-labelledby': id }, el('h3', { id }, heading), ...inside);
}

export interface RepairCardOptions {
  /** Where damaged files are kept. */
  folder: string;
  readOnly: boolean;
  /** Show these memories. `total` may be more than the ids that were sent. */
  open(ids: string[], total: number): void;
  dismiss(deleteFile: boolean): Promise<unknown>;
}

/** What a repair kept, lost and took from a backup. */
export function repairCard(s: RepairSummary, o: RepairCardOptions): HTMLElement {
  const at = new Date(s.at);
  const lost = s.lost > 0 ? `${s.lostAtLeast ? 'At least ' : ''}${s.lost.toLocaleString()} could not be recovered.`
    : s.lostAtLeast ? 'No losses found, but some of the file could not be read.' : 'Nothing was lost.';
  const group = (words: string, ids: string[], total: number, label: string) => {
    if (!total) return null;
    const show = button('Show them', () => o.open(ids, total));
    show.setAttribute('aria-label', `Show them: ${label}`);
    return el('div', { class: 'health-group' }, el('p', {}, words), show);
  };
  const error = el('div', {});
  const buttons: HTMLButtonElement[] = [];
  const dismissing = (label: string, deleteFile: boolean, cls = '') => {
    const b = button(label, () => {
      for (const x of buttons) x.disabled = true;
      error.replaceChildren();
      void o.dismiss(deleteFile).catch((e) => { error.replaceChildren(alertBox(e)); }).finally(() => { for (const x of buttons) x.disabled = false; });
    }, cls);
    buttons.push(b);
    return b;
  };
  const about = el('div', { class: 'health-file', hidden: true });
  const file = s.damagedFile ? button('Show the damaged file', () => {
    about.hidden = !about.hidden;
    file!.setAttribute('aria-expanded', String(!about.hidden));
    if (about.hidden) return about.replaceChildren();
    about.append(
      el('p', { class: 'mono' }, `${o.folder}${o.folder.includes('\\') ? '\\' : '/'}${s.damagedFile}`),
      el('p', {}, 'It holds your memories. It is removed after 90 days, or you can delete it now.'),
      ...(o.readOnly ? [] : [dismissing('Delete it and dismiss', true, 'danger-quiet')]));
  }) : null;
  file?.setAttribute('aria-expanded', 'false');
  const one = s.fromBackupCount === 1;
  return note(`Repaired ${dayWords(at)} at ${timeWords(at)}`,
    el('p', {}, `${memories(s.kept)} kept. ${lost}`),
    group(`${s.fromBackupCount.toLocaleString()} came from the backup${s.backup ? backupDay(s.backup) : ''}, so later changes to ${one ? 'it' : 'them'} may be missing.`,
      s.fromBackup, s.fromBackupCount, 'from the backup'),
    group(s.maybeDeletedCount === 1 ? '1 memory may be one you had deleted. Look at it.' : `${memories(s.maybeDeletedCount)} may be ones you had deleted. Look through them.`,
      s.maybeDeleted, s.maybeDeletedCount, 'maybe deleted before'),
    el('div', { class: 'actions' }, file, o.readOnly ? null : dismissing('Dismiss', false)),
    about, error);
}

export interface HealthNotes {
  element: HTMLElement;
  /** Ask the service again. Resolves to how many things here want the user's eye: 1 or 0. */
  refresh(): Promise<number>;
}

/** What the user should know about the vault file itself. Empty when all is well. */
export function createHealthNotes(o: { readOnly: boolean; open(ids: string[], total: number): void; onCount?(wanting: number): void }): HealthNotes {
  const element = el('div', { class: 'health-notes' });
  let shown = '';
  async function refresh(): Promise<number> {
    let h: Health;
    try { h = await api.healthStatus({}); } catch { return element.childElementCount ? 1 : 0; } // busy, restarting or too old
    const repairs = h.repairs.filter((r) => !r.dismissed);
    const say = JSON.stringify([h.blocked, h.notRepaired?.message, h.damaged, repairs, new Date().toDateString()]);
    if (say !== shown) {
      shown = say;
      element.replaceChildren(
        ...(h.blocked ? [note('This vault is read-only', el('p', {}, 'This vault was damaged again after two repairs in a week. The disk may be failing. Copy the vault folder to another disk. Until then the vault is read-only.'))] : []),
        ...(h.notRepaired && !h.blocked ? [note('This vault is damaged',
          el('p', {}, `It could not be repaired: ${h.notRepaired.message}.`),
          el('p', {}, 'Nothing was removed. The repair is tried again every day and when the app starts. Until it works there are no new backups.'))] : []),
        ...repairs.map((r) => repairCard(r, {
          folder: h.damagedFolder, readOnly: o.readOnly || h.blocked !== null, open: o.open,
          dismiss: async (deleteFile) => { await api.dismissRepair({ id: r.id, ...(deleteFile ? { deleteFile } : {}) }); await refresh(); }
        })),
        ...(h.damaged.length ? [note('Damaged text',
          el('p', {}, `The text of ${memories(h.damaged.length)} is damaged, so the app doesn’t use ${h.damaged.length === 1 ? 'it' : 'them'}.`),
          el('div', { class: 'actions' }, button('Show them', () => o.open(h.damaged, h.damaged.length))))] : []));
    }
    const wanting = element.childElementCount ? 1 : 0;
    o.onCount?.(wanting);
    return wanting;
  }
  return { element, refresh };
}
