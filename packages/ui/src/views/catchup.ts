import type { ResultOf } from '@engram/protocol';
import type { Kind } from '@engram/protocol/constants';
import { api } from '../bridge.js';
import { KIND_WORD } from '../brain/kinds.js';
import { el, button, alertBox } from '../text.js';

type Result = ResultOf<'catchup.get'>;
type Item = Result['sections'][number]['items'][number];

export interface CatchUpOptions {
  onOpen(id: string): void;
  onHighlight(ids: string[]): void;
  onFly(ids: string[]): void;
  /** A rule was decided or a clean-up undone: other views may need a new look. */
  onChanged(): void;
  onCount(needsYou: number): void;
  readOnly: boolean;
  kindOf(id: string): Kind | undefined;
}
export interface CatchUp {
  element: HTMLElement;
  refresh(): Promise<void>;
  /** The panel came into sight. */
  shown(): void;
  /** It went out of sight: after a proper look, what it showed counts as seen. */
  leave(): void;
  dispose(): void;
}

const DAY_MS = 86_400_000;
const LOOKED_MS = 5000;
const NAMED = 5;
/** Known sections in words. Any other id is skipped, so a newer service can send more. */
const HEADINGS: Record<string, string> = { needs_you: 'Needs you', learned: 'Learned', used: 'Used', tidied: 'Tidied' };
const RANGES: Array<[string, string]> = [['last', 'Since last time'], ['1', '24 hours'], ['7', '7 days'], ['30', '30 days']];

const many = (n: number, one: string, more: string) => `${n.toLocaleString()} ${n === 1 ? one : more}`;

/** One item in plain words; empty for a type this window does not know. */
export function sentence(item: Item, title: (id: string) => string | undefined, kindOf: (id: string) => Kind | undefined): string {
  const id = item.memoryIds[0];
  const name = `“${(id && title(id)) ?? '…'}”`;
  const kind = id ? kindOf(id) : undefined;
  switch (item.type) {
    case 'rule_proposed': return `Proposed rule: ${name}`;
    case 'written': return `New ${kind ? KIND_WORD[kind] : 'memory'}: ${name}`;
    case 'lesson_promoted': return `Proved itself: ${name}`;
    case 'lesson_demoted': return `No longer a proven lesson: ${name}`;
    case 'recalls': return `${many(item.count, 'recall', 'recalls')}. Used most:`;
    case 'archived': return `Archived ${many(item.count, 'unused memory', 'unused memories')}`;
    case 'deleted': return `Deleted ${many(item.count, 'long-unused memory', 'long-unused memories')}`;
    default: return '';
  }
}

function moment(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const recent = Date.now() - d.getTime() < 7 * DAY_MS;
  return `${recent ? d.toLocaleDateString(undefined, { weekday: 'long' }) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} ${time}`;
}

export function createCatchUp(o: CatchUpOptions): CatchUp {
  const body = el('div', { class: 'catch-body' });
  const range = el('select', { 'aria-label': 'Time to look back' }, ...RANGES.map(([value, label]) => el('option', { value }, label)));
  const done = button('Done', () => { seen(); void refresh(); });
  done.title = 'Next time, start from here';
  const element = el('section', { class: 'catch', 'aria-label': 'Catch up' }, el('div', { class: 'catch-head' }, el('h2', {}, 'Catch up'), range, done), body);
  const titles = new Map<string, string>();
  let current: Result | null = null;
  let painted = '';
  let asked = 0;
  let since: string | undefined; // read-only vaults: kept for this session only
  let visibleFrom: number | null = null;
  let alive = true;
  const fromLast = () => range.value === 'last';

  range.addEventListener('change', () => { done.remove(); if (fromLast()) range.after(done); void refresh(); });

  function seen(): void {
    if (!current || !fromLast()) return;
    if (o.readOnly) since = current.until;
    else void api.catchUpSeen({ until: current.until }).catch(() => { /* next time simply shows it again */ });
  }

  async function refresh(): Promise<void> {
    const mine = ++asked;
    try {
      const from = fromLast() ? since : new Date(Date.now() - Number(range.value) * DAY_MS).toISOString();
      const result = await api.catchUp(from ? { since: from } : {});
      const wanted = [...new Set(result.sections.flatMap((s) => s.items.flatMap((i) => i.memoryIds.slice(0, NAMED))))].filter((id) => !titles.has(id));
      for (let n = 0; n < wanted.length; n += 200) {
        const { items } = await api.brainTitles({ ids: wanted.slice(n, n + 200) });
        for (const t of items) titles.set(t.id, t.title);
      }
      if (mine !== asked || !alive) return;
      current = result;
      const key = JSON.stringify([result.since, result.sections, result.sections.flatMap((s) => s.items.map((i) => o.kindOf(i.memoryIds[0]) ?? null))]);
      if (key !== painted) { painted = key; paint(result); }
      o.onCount(result.sections.find((s) => s.id === 'needs_you')?.total ?? 0);
    } catch (error) {
      if (mine !== asked || !alive) return;
      painted = '';
      body.replaceChildren(alertBox(error), button('Retry', () => void refresh()));
    }
  }

  function paint(result: Result): void {
    const title = (id: string) => titles.get(id);
    const sections = result.sections.flatMap((s) => {
      const heading = HEADINGS[s.id];
      const known = s.items.filter((i) => sentence(i, title, o.kindOf));
      if (!heading || !known.length) return [];
      const more = s.id === 'used' ? 0 : s.total - s.items.length;
      return [el('section', {}, el('h3', {}, `${heading} (${s.total.toLocaleString()})`), el('ul', { class: 'catch-list' }, ...known.map((i) => row(i, title))),
        more > 0 ? el('p', { class: 'muted' }, `and ${more.toLocaleString()} more`) : null)];
    });
    const from = moment(result.since);
    body.replaceChildren(...(sections.length ? [el('p', { class: 'muted' }, `Since ${from}`), ...sections] : [el('p', { class: 'muted' }, `Nothing new since ${from}.`)]));
  }

  function row(item: Item, title: (id: string) => string | undefined): HTMLElement {
    const ids = item.memoryIds;
    const words = sentence(item, title, o.kindOf);
    const point = (node: HTMLElement, on: string[]) => {
      for (const type of ['pointerenter', 'focus']) node.addEventListener(type, () => o.onHighlight(on));
      for (const type of ['pointerleave', 'blur']) node.addEventListener(type, () => o.onHighlight([]));
      return node;
    };
    const open = (on: string[]) => () => { o.onFly(on); if (on.length === 1) o.onOpen(on[0]); };
    const main = ids.length ? point(button(words, open(ids), 'catch-item'), ids) : el('p', { class: 'catch-item' }, words);
    main.setAttribute('dir', 'auto');
    const error = el('div', {});
    const buttons: HTMLButtonElement[] = [];
    const act = (label: string, task: () => Promise<unknown>, cls = '') => {
      const b = button(label, () => {
        for (const x of buttons) x.disabled = true;
        error.replaceChildren();
        void task().then(async () => { o.onHighlight([]); o.onChanged(); await refresh(); }, (e) => {
          error.replaceChildren(alertBox(e));
          for (const x of buttons) x.disabled = false;
        });
      }, cls);
      if (o.readOnly) { b.disabled = true; b.title = 'This vault is read-only'; }
      buttons.push(b);
    };
    if (item.type === 'rule_proposed') {
      act('Approve', () => api.approveRule({ id: ids[0] }), 'primary');
      act('Reject', () => api.rejectRule({ id: ids[0] }));
    }
    const undo = item.undo;
    if (undo) act('Undo', () => api.undoSweep({ sweepId: undo.sweepId }));
    const names = item.type === 'recalls' ? ids.slice(0, NAMED).flatMap((id) => { const t = title(id); return t ? [point(button(t, open([id]), 'link catch-name'), [id])] : []; }) : [];
    return el('li', {}, main, names.length ? el('div', { class: 'catch-names' }, ...names) : null, buttons.length ? el('div', { class: 'actions' }, ...buttons) : null, error);
  }

  return {
    element,
    refresh,
    shown() { visibleFrom ??= Date.now(); },
    leave() {
      if (visibleFrom !== null && Date.now() - visibleFrom >= LOOKED_MS) seen();
      visibleFrom = null;
    },
    dispose() { alive = false; asked += 1; }
  };
}
