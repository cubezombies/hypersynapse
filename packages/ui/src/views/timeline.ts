import type { ResultOf } from '@memory-vault/protocol';
import { api } from '../bridge.js';
import { el, append, button, alertBox } from '../text.js';

type Event = ResultOf<'events.list'>['items'][number];
type Memory = ResultOf<'memory.get'>;

const PAGE = 200;

export interface TimelineOptions {
  onOpenMemory(id: string): void;
}

const dataKind = (data: unknown): string =>
  data && typeof data === 'object' && typeof (data as { kind?: unknown }).kind === 'string' ? (data as { kind: string }).kind : '';

/** Events grouped by day, newest first, paged; existing memories are clickable. */
export async function renderTimeline(container: HTMLElement, opts: TimelineOptions): Promise<void> {
  const events: Event[] = [];
  const memories = new Map<string, Memory | null>();
  const list = el('ol', { class: 'timeline', 'aria-label': 'Events by day' });
  const more = el('div', {});
  append(container, el('h2', {}, 'Timeline'), list, more);

  async function lookup(ids: string[]): Promise<void> {
    await Promise.all(ids.filter((id) => !memories.has(id)).map(async (id) => {
      memories.set(id, null);
      try { memories.set(id, await api.get({ id })); } catch { /* deleted or unreadable: stays null */ }
    }));
  }

  function item(ev: Event): HTMLElement {
    const m = ev.memoryId ? memories.get(ev.memoryId) ?? null : null;
    const kind = m?.kind ?? dataKind(ev.data);
    const text = kind ? `${ev.type} · ${kind}` : ev.type;
    const time = el('time', { datetime: ev.at, class: 'muted' }, ev.at.slice(11, 16));
    if (m) {
      const b = button(text, () => opts.onOpenMemory(m.id), 'link');
      return el('li', { class: 'event' }, time, b, el('span', { class: 'muted' }, m.title));
    }
    return el('li', { class: 'event' }, time, el('span', {}, text), ev.memoryId ? el('span', { class: 'muted' }, 'deleted memory') : null);
  }

  function draw(): void {
    const days = new Map<string, Event[]>();
    for (const ev of events) {
      const day = ev.at.slice(0, 10);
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
      const page = await api.listEvents({ limit: PAGE, ...(cursor ? { cursor } : {}) });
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
