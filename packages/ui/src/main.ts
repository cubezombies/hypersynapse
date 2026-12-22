/// <reference types="vite/client" />
import './styles.css';
import { PROTOCOL_VERSION } from '@engram/protocol/constants';
import { api, hasBridge } from './bridge.js';
import { el, clear, button, alertBox, fmtDate } from './text.js';
import { renderDetail } from './views/detail.js';
import { renderRules } from './views/rules.js';
import { createFilters } from './views/filters.js';
import { renderGraph } from './views/graph.js';
import { renderTimeline } from './views/timeline.js';
import { renderCompose } from './views/compose.js';
import { renderSettings } from './views/settings.js';

export type View = 'memories' | 'rules';

export interface Shell {
  main: HTMLElement;
  openMemory(id: string): void;
  show(view: View): Promise<void>;
  filters: ReturnType<typeof createFilters>;
}

/** Extra views (graph, timeline) register here before boot. */
const extraViews: Array<{ id: string; label: string; render(container: HTMLElement, shell: Shell): Promise<void> }> = [];
export function registerView(view: (typeof extraViews)[number]): void {
  extraViews.push(view);
}

registerView({ id: 'graph', label: 'Graph', render: async (container, shell) => {
  await renderGraph(container, {
    filters: () => shell.filters.get(),
    onOpenMemory: shell.openMemory,
    onShowFilters: () => shell.filters.element.querySelector<HTMLElement>('input, select')?.focus()
  });
} });
registerView({ id: 'compose', label: 'New memory', render: async (container, shell) => {
  renderCompose(container, { onSaved: shell.openMemory });
} });
registerView({ id: 'timeline', label: 'Timeline', render: (container, shell) => renderTimeline(container, { onOpenMemory: shell.openMemory }) });

/** Start the UI. Without a host bridge it shows one message and does nothing else. */
export async function boot(): Promise<void> {
  document.body.replaceChildren();
  if (!hasBridge()) {
    document.body.append(el('main', { class: 'no-host' },
      el('h1', {}, 'Engram'),
      el('p', {}, 'This view must be opened by an app with a Engram.')));
    return;
  }

  const main = el('main', { id: 'main', class: 'view', tabindex: -1 });
  const detail = el('aside', { class: 'detail', 'aria-label': 'Memory detail' }, el('p', { class: 'muted' }, 'Select a memory to see it here.'));
  const title = el('span', { class: 'vault-name' }, 'Engram');
  const navButtons = new Map<string, HTMLButtonElement>();
  let current = 'memories';

  const openMemory = (id: string) => void renderDetail(detail, id, {
    onNavigate: openMemory,
    onDeleted: () => void show(current),
    onChanged: () => void show(current)
  });
  const filters = createFilters(() => { if (current !== 'rules' && current !== 'settings') void show(current); });

  const shell: Shell = { main, openMemory, show: (v) => show(v), filters };

  async function show(view: string): Promise<void> {
    current = view;
    for (const [v, b] of navButtons) b.setAttribute('aria-current', v === view ? 'page' : 'false');
    clear(main);
    if (view === 'rules') return renderRules(main, { onNavigate: openMemory });
    if (view === 'settings') return renderSettings(main);
    const extra = extraViews.find((x) => x.id === view);
    if (extra) return extra.render(main, shell);
    try {
      const snap = await api.graphSnapshot({ mode: 'full', filters: filters.get(), limit: 500 });
      const rows = snap.nodes.map((m) => {
        const row = el('button', { type: 'button', class: 'row' },
          el('span', { class: 'row-title' }, m.title),
          el('span', { class: 'badge' }, m.kind ?? ''),
          el('span', { class: `badge status-${m.status}` }, m.status ?? ''),
          el('span', { class: 'muted' }, `conf ${(m.confidence ?? 0).toFixed(2)}`));
        row.addEventListener('click', () => openMemory(m.id));
        return el('li', {}, row);
      });
      main.append(el('h2', {}, `Memories (${snap.totalMatching})`));
      if (snap.truncated) main.append(el('p', { class: 'muted' }, `Showing ${snap.nodes.length} of ${snap.totalMatching}. Narrow the filters to see the rest.`));
      main.append(rows.length ? el('ul', { class: 'rows' }, ...rows) : el('p', { class: 'muted' }, 'Nothing matches these filters.'));
    } catch (error) {
      main.append(alertBox(error));
    }
  }

  const navItem = (id: string, label: string) => {
    const b = button(label, () => void show(id), 'nav-item');
    navButtons.set(id, b);
    return b;
  };

  document.body.append(
    el('a', { class: 'skip', href: '#main' }, 'Skip to content'),
    el('div', { class: 'shell' },
      el('header', { class: 'top' }, title),
      el('nav', { class: 'side', 'aria-label': 'Views' },
        navItem('memories', 'Memories'),
        ...extraViews.map((v) => navItem(v.id, v.label)),
        navItem('rules', 'Rules'),
        navItem('settings', 'Settings'),
        filters.element),
      main,
      detail)
  );

  try {
    const info = await api.hello({ clientProtocol: PROTOCOL_VERSION });
    title.textContent = `Engram · ${info.appId}${info.readOnly ? ' · read-only' : ''}`;
  } catch (error) {
    main.append(alertBox(error));
  }
  await show('memories');
}

export { fmtDate };

if (import.meta.env?.MODE !== 'test') void boot();
