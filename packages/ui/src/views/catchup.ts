import type { ResultOf } from '@hypersynapse/protocol';
import type { Kind } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { KIND_WORD } from '../brain/kinds.js';
import { el, button, alertBox } from '../text.js';
import { createHealthNotes } from './repair.js';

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
  /** Whether the service knows reflection. If not, it is never asked about it. */
  reflecting: boolean;
  kindOf(id: string): Kind | undefined;
  /** Show a list of memories. Left out when the service does not know about repairs. */
  onList?(ids: string[], total: number): void;
}
export interface CatchUp {
  element: HTMLElement;
  refresh(): Promise<void>;
  /** Ask whether the app is reflecting right now. */
  look(): Promise<void>;
  /** The panel came into sight. */
  shown(): void;
  /** Something else took its place: what comes in from here on is not seen. */
  hidden(): void;
  /** The window closes: after a proper look, what the panel showed counts as seen. */
  leave(): void;
  dispose(): void;
}

const DAY_MS = 86_400_000;
const LOOKED_MS = 5000;
const NAMED = 5;
/** Known sections in words. Any other id is skipped, so a newer service can send more. */
const HEADINGS: Record<string, string> = { needs_you: 'Needs you', reflected: 'Reflected', learned: 'Learned', used: 'Used', tidied: 'Tidied' };
const KEPT = { edited: 'Kept: you edited it since.', confirmed: 'Kept: you confirmed it since.', proven: 'Kept: it has proved itself since.', taught: 'Kept: the app has learned it again since.' };
const RANGES: Array<[string, string]> = [['last', 'Since last time'], ['1', '24 hours'], ['7', '7 days'], ['30', '30 days']];

const many = (n: number, one: string, more: string) => `${n.toLocaleString()} ${n === 1 ? one : more}`;

/** One item in plain words; empty for a type this window does not know. */
export function sentence(item: Item, title: (id: string) => string | undefined, kindOf: (id: string) => Kind | undefined): string {
  const id = item.memoryIds[0];
  const [name, other] = [0, 1].map((n) => `“${(item.memoryIds[n] && title(item.memoryIds[n])) ?? '…'}”`);
  const kind = id ? kindOf(id) : undefined;
  switch (item.type) {
    case 'rule_proposed': return `Proposed rule: ${name}`;
    case 'built_on_wrong': return item.memoryIds.length > 1 ? `Built on something wrong: ${name}, learned from ${other}` : `Built on something wrong that is deleted now: ${name}`;
    case 'written': return `New ${kind ? KIND_WORD[kind] : 'memory'}: ${name}`;
    case 'lesson_promoted': return `Proved itself: ${name}`;
    case 'lesson_demoted': return `No longer a proven lesson: ${name}`;
    case 'lesson_no_help': return `No longer a proven lesson, because it doesn’t seem to help: ${name}`;
    case 'lesson_doubtful': return `This lesson of yours doesn’t seem to help: ${name}`;
    case 'recalls': return `${many(item.count, 'recall', 'recalls')}. Used most:`;
    case 'archived': return `Archived ${many(item.count, 'unused memory', 'unused memories')}`;
    case 'deleted': return `Deleted ${many(item.count, 'long-unused memory', 'long-unused memories')}`;
    case 'reflected_lesson': return `New lesson: ${name}`;
    case 'reflected_skill': return `New skill: ${name}`;
    case 'reflected_rule': return `Proposed rule: ${name}`;
    case 'reflected_connection': return `Connected: ${name} and ${other}`;
    case 'reflected_known': return `More support for: ${name}`;
    case 'reflected_merged': return `Merged ${other} into ${name}, which says the same`;
    case 'contradiction': return `These two disagree: ${name} and ${other}`;
    case 'merge_suggested': return `Do these say the same? ${name} and ${other}`;
    default: return '';
  }
}

interface Part { key: string; make(): HTMLElement; fill?(node: HTMLElement): void }
const keys = new WeakMap<Element, string>();
/** Make the children of `parent` these parts, in this order, keeping every node whose part is still there. */
function patch(parent: HTMLElement, parts: Part[]): void {
  const old = new Map<string, HTMLElement[]>();
  for (const node of [...parent.children] as HTMLElement[]) {
    const key = keys.get(node);
    if (key === undefined) node.remove();
    else old.set(key, [...(old.get(key) ?? []), node]);
  }
  const wanted = parts.map((p) => {
    const node = old.get(p.key)?.shift() ?? p.make();
    keys.set(node, p.key);
    p.fill?.(node);
    return node;
  });
  for (const gone of old.values()) for (const node of gone) node.remove();
  let at = parent.firstElementChild;
  for (const node of wanted) {
    if (node === at) at = at.nextElementSibling;
    else parent.insertBefore(node, at);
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
  const done = button('Done', () => { if (current) seen(current.until); looked = null; lookedMs = 0; void refresh(); });
  done.title = 'Next time, start from here';
  const element = el('section', { class: 'catch', 'aria-label': 'Catch up' }, el('div', { class: 'catch-head' }, el('h2', {}, 'Catch up'), range, done));
  const now = el('p', { role: 'status' });
  const stopError = el('div', {});
  const stop = button('Stop', () => {
    stop.disabled = true;
    stopError.replaceChildren();
    void api.stopReflection({}).then(() => running(false), (e) => { stopError.replaceChildren(alertBox(e)); }).finally(() => { stop.disabled = false; });
  });
  stop.hidden = true;
  /** What an undo came to, for screen readers; on screen it stands beside its item. */
  const told = el('p', { role: 'status', class: 'sr-only' });
  if (o.reflecting) element.append(el('div', { class: 'catch-now' }, now, stop, stopError), told);
  const health = o.onList ? createHealthNotes({
    readOnly: o.readOnly,
    open: o.onList,
    onCount(n) { if (alive && n !== unwell) { unwell = n; o.onCount(needsYou + unwell); } }
  }) : null;
  if (health) element.append(health.element);
  element.append(body);
  let needsYou = 0;
  let unwell = 0;
  /** Results that were to be undone and stayed, by reflection, with the reason in words. */
  const kept = new Map<string, string>();
  let looking = false;
  let titles = new Map<string, string>();
  let current: Result | null = null;
  /** The time of the last result that was on screen, and of the last one that was looked at properly. */
  let onShow: string | null = null;
  let looked: string | null = null;
  let lookedMs = 0;
  let lit: HTMLElement | null = null;
  let asked = 0;
  let since: string | undefined; // read-only vaults: kept for this session only
  let visibleFrom: number | null = null;
  let ofLast = false; // `current` looks back to last time, not over a chosen range
  let alive = true;
  const fromLast = () => range.value === 'last';

  range.addEventListener('change', () => { done.remove(); if (fromLast()) range.after(done); void refresh(); });

  function running(on: boolean): void {
    if (stop.hidden === !on) return; // said once, not at every look
    if (!on && document.activeElement === stop) range.focus();
    now.textContent = on ? 'Reflecting now' : '';
    stop.hidden = !on;
  }
  async function look(): Promise<void> {
    if (!o.reflecting || looking) return;
    looking = true;
    try {
      const status = await api.reflectionStatus({});
      if (alive) running(status.running);
    } catch { /* busy or restarting: the next look tells */
    } finally { looking = false; }
  }

  function seen(until: string): void {
    if (o.readOnly) since = until;
    else void api.catchUpSeen({ until }).catch(() => { /* next time simply shows it again */ });
  }

  async function refresh(): Promise<void> {
    const mine = ++asked;
    void health?.refresh();
    const last = fromLast();
    try {
      const from = last ? since : new Date(Date.now() - Number(range.value) * DAY_MS).toISOString();
      const result = await api.catchUp(from ? { since: from } : {});
      const wanted = [...new Set(result.sections.flatMap((s) => s.items.flatMap((i) => i.memoryIds.slice(0, NAMED))))];
      const names = new Map<string, string>(); // asked again each time: a memory may have been renamed
      for (let n = 0; n < wanted.length; n += 200) {
        const { items } = await api.brainTitles({ ids: wanted.slice(n, n + 200) });
        for (const t of items) names.set(t.id, t.title);
      }
      if (mine !== asked || !alive) return;
      current = result;
      titles = names;
      paint(result);
      ofLast = last;
      if (visibleFrom !== null && last) onShow = result.until;
      needsYou = result.sections.find((s) => s.id === 'needs_you')?.total ?? 0;
      o.onCount(needsYou + unwell);
    } catch (error) {
      if (mine !== asked || !alive) return;
      body.replaceChildren(alertBox(error), button('Retry', () => void refresh()));
    }
  }

  function hidden(): void {
    if (visibleFrom === null) return;
    if (fromLast()) lookedMs += Date.now() - visibleFrom;
    visibleFrom = null;
    if (lookedMs < LOOKED_MS || !onShow) return;
    looked = onShow;
    lookedMs = 0;
  }

  function paint(result: Result): void {
    const title = (id: string) => titles.get(id);
    const sections = result.sections.flatMap((s) => {
      const heading = HEADINGS[s.id];
      const known = s.items.filter((i) => sentence(i, title, o.kindOf));
      if (!heading || !known.length) return [];
      const more = s.id === 'used' ? 0 : s.total - s.items.length;
      const rowsOf = (items: Item[]) => items.map((i): Part => ({ key: JSON.stringify([i, leads(i), sentence(i, title, o.kindOf), named(i).map(title), i.reflection && kept.get(i.reflection.id)]), make: () => row(i, title) }));
      const rows = s.id === 'reflected' ? sessions(known, rowsOf) : rowsOf(known);
      return [{
        key: s.id,
        make: () => el('section', { 'data-section': s.id }, el('h3', {}), el(s.id === 'reflected' ? 'div' : 'ul', { class: 'catch-list' }), el('p', { class: 'muted' })),
        fill(node: HTMLElement) {
          const [h, list, rest] = [...node.children] as HTMLElement[];
          h.textContent = `${heading} (${s.total.toLocaleString()})`;
          rest.textContent = more > 0 ? `and ${more.toLocaleString()} more` : '';
          rest.hidden = more <= 0;
          patch(list, rows);
        }
      }];
    });
    const from = moment(result.since);
    // News comes in while someone reads: only what differs is replaced, so the focus and the pointer stay where they are.
    const focused = body.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const place = focused?.closest('[data-section]')?.getAttribute('data-section');
    const label = focused?.textContent;
    const nth = focused && place ? [...focused.closest('[data-section]')!.querySelectorAll('button')].indexOf(focused as HTMLButtonElement) : 0;
    patch(body, [{ key: 'since', make: () => el('p', { class: 'muted' }), fill: (p) => { p.textContent = sections.length ? `Since ${from}` : `Nothing new since ${from}.`; } }, ...sections]);
    if (lit && !body.contains(lit)) { lit = null; o.onHighlight([]); }
    if (focused && !body.contains(focused)) {
      const near = [...body.querySelectorAll<HTMLButtonElement>(`[data-section="${place}"] button`)];
      (near.find((b) => b.textContent === label) ?? near[Math.min(nth, near.length - 1)] ?? range).focus();
    }
  }

  /** What was reflected, one group per session, each with a button that takes all of it back. */
  function sessions(items: Item[], rowsOf: (items: Item[]) => Part[]): Part[] {
    const groups = new Map<string, Item[]>();
    for (const i of items) {
      const id = i.reflection?.sessionId ?? '';
      groups.set(id, [...(groups.get(id) ?? []), i]);
    }
    return [...groups].map(([sessionId, own]) => {
      const when = groups.size > 1 ? own[0].at : null;
      const undoable = own.some((i) => i.reflection?.canUndo);
      return {
        key: JSON.stringify([sessionId, when, undoable]),
        make() {
          const error = el('div', {});
          const { act, buttons } = actions(error);
          if (undoable) act('Undo all', () => undo({ sessionId }));
          if (when) buttons[0]?.setAttribute('aria-label', `Undo all from ${moment(when)}`);
          return el('div', { class: 'catch-session' },
            el('div', { class: 'catch-session-head' }, when ? el('time', { datetime: when, class: 'muted' }, moment(when)) : null, ...buttons), error, el('ul', { class: 'catch-list' }));
        },
        fill(node) { patch(node.lastElementChild as HTMLElement, rowsOf(own)); }
      };
    });
  }

  async function undo(what: { reflectionId: string } | { sessionId: string }): Promise<void> {
    const r = await api.undoReflection(what);
    for (const k of r.kept) kept.set(k.reflectionId, KEPT[k.why]);
    told.textContent = [r.undone ? `Undone: ${r.undone}.` : '', ...new Set(r.kept.map((k) => KEPT[k.why]))].filter(Boolean).join(' ');
  }

  /** Buttons that change the vault: off while one works, and in a read-only vault. Errors land in `error`. */
  function actions(error: HTMLElement) {
    const buttons: HTMLButtonElement[] = [];
    const act = (label: string, task: () => Promise<unknown>, cls = '') => {
      const b = button(label, () => {
        for (const x of buttons) x.disabled = true;
        error.replaceChildren();
        void task().then(async () => { o.onHighlight([]); o.onChanged(); await refresh(); }, (e) => {
          error.replaceChildren(alertBox(e));
        }).finally(() => { for (const x of buttons) x.disabled = false; });
      }, cls);
      if (o.readOnly) { b.disabled = true; b.title = 'This vault is read-only'; }
      buttons.push(b);
    };
    return { act, buttons };
  }

  /** Memories an item lists by name, so that each can be opened: the most used ones, or both of a pair. */
  const named = (i: Item) => (i.type === 'recalls' || i.type === 'built_on_wrong' || (i.reflection && i.memoryIds.length > 1) ? i.memoryIds.slice(0, NAMED) : []);

  /** Whether a click on it leads anywhere: a group only when the brain shows some of it. */
  const leads = (i: Item) => i.memoryIds.length === 1 || i.memoryIds.some((id) => o.kindOf(id) !== undefined);

  function row(item: Item, title: (id: string) => string | undefined): HTMLElement {
    const ids = item.memoryIds;
    const words = sentence(item, title, o.kindOf);
    const point = (node: HTMLElement, on: string[]) => {
      for (const type of ['pointerenter', 'focus']) node.addEventListener(type, () => { lit = node; o.onHighlight(on); });
      for (const type of ['pointerleave', 'blur']) node.addEventListener(type, () => { lit = null; o.onHighlight([]); });
      return node;
    };
    const open = (id: string) => () => { o.onFly([id]); o.onOpen(id); };
    const about = item.reflection;
    const all = [...new Set([...ids, ...(about?.sourceIds ?? [])])];
    const main = leads(item) ? point(button(words, () => { o.onFly(all); if (ids.length === 1) o.onOpen(ids[0]); }, 'catch-item'), all) : el('p', { class: 'catch-item' }, words);
    main.setAttribute('dir', 'auto');
    const error = el('div', {});
    const { act, buttons } = actions(error);
    if (item.type === 'rule_proposed') {
      act('Approve', () => api.approveRule({ id: ids[0] }), 'primary');
      act('Reject', () => api.rejectRule({ id: ids[0] }));
    }
    if (item.type === 'built_on_wrong') {
      act('Keep', () => api.resolveWrong({ id: ids[0], causeId: ids[1], keep: true }));
      act('Archive', () => api.resolveWrong({ id: ids[0], keep: false }));
    }
    if (item.type === 'lesson_doubtful') {
      act('Keep', () => api.keepLesson({ id: ids[0] }));
      act('Archive', () => api.archive({ id: ids[0] }));
    }
    const sweep = item.undo;
    if (sweep) act('Undo', () => api.undoSweep({ sweepId: sweep.sweepId }));
    if (about) {
      const keep = (id: string) => () => api.resolveReflection({ reflectionId: about.id, keep: id });
      if (item.type === 'contradiction') {
        for (const id of ids) act(`Keep “${title(id) ?? '…'}”`, keep(id), 'catch-keep');
        act('Both are right', keep('both'));
      } else if (item.type === 'merge_suggested') {
        const stay = about.keep ?? ids[0];
        act(`Merge, keep “${title(stay) ?? '…'}”`, keep(stay), 'catch-keep');
        act('Keep both', keep('both'));
      } else if (about.canUndo) act('Undo', () => undo({ reflectionId: about.id }));
    }
    const note = about && kept.get(about.id);
    const names = named(item).flatMap((id) => {
      const t = title(id);
      if (!t) return [];
      const b = point(button(t, open(id), 'link catch-name'), [id]);
      b.setAttribute('dir', 'auto');
      return [b];
    });
    return el('li', {}, main, about ? el('p', { class: 'catch-reason', dir: 'auto' }, about.reason) : null, note ? el('p', { class: 'catch-reason' }, note) : null, names.length ? el('div', { class: 'catch-names' }, ...names) : null, buttons.length ? el('div', { class: 'actions' }, ...buttons) : null, error);
  }

  return {
    element,
    refresh,
    look,
    shown() {
      visibleFrom ??= Date.now();
      if (current && ofLast) onShow = current.until;
    },
    hidden,
    leave() {
      hidden();
      if (looked) seen(looked);
      looked = null;
    },
    dispose() { alive = false; asked += 1; }
  };
}
