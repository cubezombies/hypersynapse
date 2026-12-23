import type { ResultOf } from '@hypersynapse/protocol';
import { EVENT_TYPES } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { el, append, button, alertBox } from '../text.js';

type Event = ResultOf<'events.list'>['items'][number];
type Memory = ResultOf<'memory.get'>;

const PAGE = 200;

export interface TimelineOptions {
  onOpenMemory(id: string): void;
}

// One recall per model turn would bury everything else, so recalls (and their daily summaries) are shown only on request.
const WITHOUT_RECALLS = EVENT_TYPES.filter((t) => t !== 'recalled' && t !== 'recalls_compacted');
/** How many memories a swept entry lists when opened; the rest are counted. */
const SWEEP_SHOWN = 50;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const num = (data: unknown, key: string): number => {
  const v = data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
  return typeof v === 'number' ? v : 0;
};
const strings = (data: unknown, key: string): string[] => {
  const v = data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};
/** What a reflection stored, in words; a newer service may store more. */
const WRONG: Record<string, string> = { wrong_marked: 'Called wrong', wrong_undone: 'Not wrong after all', wrong_resolved: 'Looked at, because it was built on something wrong' };
const REFLECTED: Record<string, string> = {
  lesson: 'new lesson', skill: 'new skill', rule: 'proposed rule', connection: 'connected two memories', known: 'more support', merged: 'merged two memories', waiting: 'a question for you'
};
const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const localTime = (iso: string) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

const dataKind = (data: unknown): string =>
  data && typeof data === 'object' && typeof (data as { kind?: unknown }).kind === 'string' ? (data as { kind: string }).kind : '';

/** Events grouped by day, newest first, paged; existing memories are clickable. */
export async function renderTimeline(container: HTMLElement, opts: TimelineOptions): Promise<void> {
  const events: Event[] = [];
  const memories = new Map<string, Memory | null>();
  const list = el('ol', { class: 'timeline', 'aria-label': 'Events by day' });
  const more = el('div', {});
  let showRecalls = false;
  const toggle = button('Show recalls', () => {
    showRecalls = !showRecalls;
    toggle.textContent = showRecalls ? 'Hide recalls' : 'Show recalls';
    toggle.setAttribute('aria-pressed', String(showRecalls));
    events.length = 0;
    void load();
  }, '');
  toggle.setAttribute('aria-pressed', 'false');
  append(container, el('h2', {}, 'Timeline'), toggle, list, more);

  // One call for the page: deleted memories are simply absent and stay null.
  async function lookup(ids: string[]): Promise<void> {
    const wanted = ids.filter((id) => !memories.has(id));
    if (!wanted.length) return;
    for (const id of wanted) memories.set(id, null);
    try {
      const found = await api.list({ ids: wanted, limit: wanted.length });
      for (const m of found.items) memories.set(m.id, m);
    } catch { /* unreadable: the events still show, without links */ }
  }

  /** A retention sweep: the archive kind opens its memories with Undo; deletions only report the count. */
  function sweptItem(ev: Event, time: HTMLElement): HTMLElement {
    const count = num(ev.data, 'count');
    const data = ev.data as { sweepId?: unknown; kind?: unknown };
    if (data?.kind === 'delete') return el('li', { class: 'event' }, time, el('span', {}, `Retention deleted ${plural(count, 'memory', 'memories')}`));
    const panel = el('div', { class: 'sweep' });
    const open = button(`Retention archived ${plural(count, 'memory', 'memories')}`, () => {
      open.setAttribute('aria-expanded', 'true');
      void showSweep();
    }, 'link');
    open.setAttribute('aria-expanded', 'false');
    async function showSweep(): Promise<void> {
      const ids = strings(ev.data, 'ids');
      const shown = ids.slice(0, SWEEP_SHOWN);
      await lookup(shown);
      const status = el('p', { role: 'status', 'aria-live': 'polite' });
      const undo = button('Undo', () => {
        undo.disabled = true;
        void api.undoSweep({ sweepId: String(data.sweepId) })
          .then((r) => status.replaceChildren(`Restored ${plural(r.restored, 'memory', 'memories')}`))
          .catch((error) => { undo.disabled = false; status.replaceChildren(alertBox(error)); });
      }, '');
      panel.replaceChildren();
      append(panel,
        el('ul', { class: 'events' }, ...shown.map((id) => {
          const m = memories.get(id);
          return el('li', {}, m ? button(m.title, () => opts.onOpenMemory(m.id), 'link') : el('span', { class: 'muted' }, 'deleted memory'));
        })),
        ids.length > shown.length ? el('p', { class: 'muted' }, `and ${ids.length - shown.length} more`) : null,
        el('div', { class: 'actions' }, undo),
        status);
    }
    return el('li', { class: 'event' }, time, open, panel);
  }

  function item(ev: Event): HTMLElement {
    if (ev.type === 'swept') return sweptItem(ev, el('time', { datetime: ev.at, class: 'muted' }, localTime(ev.at)));
    if (ev.type === 'recalls_compacted') {
      return el('li', { class: 'event' }, el('span', {}, `Recalls on this day: ${num(ev.data, 'count')}`));
    }
    if (ev.type === 'repaired') {
      return el('li', { class: 'event' }, el('time', { datetime: ev.at, class: 'muted' }, localTime(ev.at)), el('span', {}, 'The vault was damaged and has been repaired'));
    }
    const m = ev.memoryId ? memories.get(ev.memoryId) ?? null : null;
    if (ev.type === 'lesson_promoted' || ev.type === 'lesson_demoted') {
      const text = `${ev.type === 'lesson_promoted' ? 'Lesson promoted' : 'Lesson demoted'}: ${m?.title ?? 'deleted memory'}`;
      return el('li', { class: 'event' }, el('time', { datetime: ev.at, class: 'muted' }, localTime(ev.at)),
        m ? button(text, () => opts.onOpenMemory(m.id), 'link') : el('span', {}, text));
    }
    const kind = m?.kind ?? dataKind(ev.data);
    const did = ev.type === 'reflected' ? REFLECTED[(ev.data as { stored?: string } | null)?.stored ?? ''] : undefined;
    const text = ev.type === 'reflected' ? `Reflection${did ? `: ${did}` : ''}` : WRONG[ev.type] ?? (kind ? `${ev.type} · ${kind}` : ev.type);
    const time = el('time', { datetime: ev.at, class: 'muted' }, localTime(ev.at));
    if (m) {
      const b = button(text, () => opts.onOpenMemory(m.id), 'link');
      return el('li', { class: 'event' }, time, b, el('span', { class: 'muted' }, m.title));
    }
    return el('li', { class: 'event' }, time, el('span', {}, text), ev.memoryId ? el('span', { class: 'muted' }, 'deleted memory') : null);
  }

  function draw(): void {
    const days = new Map<string, Event[]>();
    for (const ev of events) {
      const day = localDay(ev.at);
      (days.get(day) ?? days.set(day, []).get(day)!).push(ev);
    }
    const max = Math.max(1, ...[...days.values()].map((d) => d.length));
    list.replaceChildren(...[...days].map(([day, evs]) => {
      const fill = el('span', {});
      fill.style.width = `${Math.round((evs.length / max) * 100)}%`;
      return el('li', { class: 'day' },
        el('div', { class: 'day-head' },
          el('h3', {}, el('time', { datetime: day }, day)),
          el('span', { class: 'day-count', 'aria-label': `${evs.length} events` }, String(evs.length)),
          el('div', { class: 'day-bar', 'aria-hidden': 'true' }, fill)),
        el('ul', { class: 'events' }, ...evs.map(item)));
    }));
  }

  async function load(cursor?: string): Promise<void> {
    more.replaceChildren();
    try {
      const page = await api.listEvents({ limit: PAGE, ...(showRecalls ? {} : { types: [...WITHOUT_RECALLS] }), ...(cursor ? { cursor } : {}) });
      await lookup([...new Set(page.items.map((e) => e.memoryId).filter((x): x is string => !!x))]);
      events.push(...page.items);
      draw();
      if (!events.length) more.replaceChildren(el('p', { class: 'muted' }, 'No events yet.'));
      else if (page.nextCursor) more.replaceChildren(button('Load older events', () => void load(page.nextCursor!), ''));
    } catch (error) {
      more.replaceChildren(alertBox(error));
    }
  }

  await load();
}
