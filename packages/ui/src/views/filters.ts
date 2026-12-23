import { KINDS, STATUSES, TRUST } from '@hypersynapse/protocol/constants';
import type { GraphFilters } from '@hypersynapse/protocol';
import { el } from '../text.js';

export interface FiltersHandle { get(): GraphFilters; element: HTMLElement; search: HTMLInputElement }

/** Filter controls; onChange fires 200 ms after the last edit with the current GraphFilters. */
export function createFilters(onChange: (filters: GraphFilters) => void, delayMs = 200): FiltersHandle {
  const checks = (name: string, values: readonly string[], checked: readonly string[] = []) =>
    el('fieldset', { class: 'checks' }, el('legend', {}, name),
      ...values.map((v) => el('label', {}, el('input', { type: 'checkbox', name, value: v, checked: checked.includes(v) }), ` ${v}`)));

  const search = el('input', { type: 'search', name: 'search', id: 'f-search', placeholder: 'Titles and bodies' });
  const tags = el('input', { name: 'tags', id: 'f-tags', placeholder: 'tag, tag' });
  const from = el('input', { type: 'date', name: 'from', id: 'f-from' });
  const to = el('input', { type: 'date', name: 'to', id: 'f-to' });
  const element = el('form', { class: 'filters', role: 'search', onsubmit: ((e: Event) => e.preventDefault()) as EventListener },
    el('label', { for: 'f-search' }, 'Search'), search,
    checks('kind', KINDS),
    checks('status', STATUSES, ['active', 'proposed']),
    checks('trust', TRUST),
    el('label', { for: 'f-tags' }, 'Tags'), tags,
    el('label', { for: 'f-from' }, 'From'), from,
    el('label', { for: 'f-to' }, 'To'), to
  );

  const picked = (name: string) => [...element.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`)].map((i) => i.value);
  const get = (): GraphFilters => {
    const f: GraphFilters = { status: picked('status') as GraphFilters['status'] };
    const kinds = picked('kind');
    if (kinds.length) f.kinds = kinds as GraphFilters['kinds'];
    const trust = picked('trust');
    if (trust.length) f.trust = trust as GraphFilters['trust'];
    const t = tags.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (t.length) f.tags = t;
    if (from.value) f.from = new Date(`${from.value}T00:00:00`).toISOString();
    if (to.value) f.to = new Date(`${to.value}T23:59:59.999`).toISOString();
    if (search.value.trim()) f.search = search.value.trim();
    return f;
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange(get());
    }, delayMs);
  };
  element.addEventListener('input', schedule);
  element.addEventListener('change', schedule);
  return { get, element, search };
}
