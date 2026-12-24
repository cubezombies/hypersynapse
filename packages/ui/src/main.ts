/// <reference types="vite/client" />
import './styles.css';
import { KINDS, PROTOCOL_VERSION, type Kind } from '@hypersynapse/protocol/constants';
import { api, hasBridge } from './bridge.js';
import { KIND_META } from './brain/kinds.js';
import { el, button, alertBox, fmtDate } from './text.js';
import { renderAnswer } from './views/answer.js';
import { createBrainView, type BrainView } from './views/brain.js';
import { createCatchUp, type CatchUp } from './views/catchup.js';
import { renderCompose } from './views/compose.js';
import { renderDetail } from './views/detail.js';
import { createFilters } from './views/filters.js';
import { renderLearning } from './views/learning.js';
import { renderRules } from './views/rules.js';
import { renderSettings } from './views/settings.js';
import { mountVaults } from './views/vaults.js';
import { renderTimeline } from './views/timeline.js';

type View = 'brain' | 'memories' | 'learning' | 'timeline' | 'rules' | 'settings' | 'compose';
const TOO_OLD = "This app's HyperSynapse is too old for the brain view. Update the app to see it.";
const HITS = 200;
/** Changes come in bursts (an import, a sweep): look at Catch up again once they pause. */
const SETTLE_MS = 1500;

/** The brain needs protocol 1.4, reflection 1.5. Decided by version: some hosts drop error codes on the way. */
const speaks = (protocol: string, least: number) => { const [major, minor] = protocol.split('.').map(Number); return major === 1 && minor >= least; };

/** Start the UI. Without a host bridge it shows one message and does nothing else. Returns what ends it. */
export async function boot(): Promise<() => void> {
  document.body.replaceChildren();
  if (!hasBridge()) {
    document.body.append(el('main', { class: 'no-host' },
      el('h1', {}, 'HyperSynapse'),
      el('p', {}, 'This view must be opened by an app with a HyperSynapse.')));
    return () => {};
  }

  const main = el('main', { id: 'main', class: 'view', tabindex: -1 });
  const detail = el('aside', { class: 'detail', id: 'panel', 'aria-label': 'Details', tabindex: -1 }, el('p', { class: 'muted' }, 'Select a memory to see it here.'));
  const title = el('span', { class: 'vault-name' }, 'HyperSynapse');
  const search = el('input', { type: 'search', class: 'top-search', 'aria-label': 'Search memories', placeholder: 'Search memories' });
  const badge = el('span', { class: 'count', hidden: true });
  const kinds = el('div', { class: 'kinds', role: 'group', 'aria-label': 'Kinds' });
  const nav = el('nav', { class: 'views', 'aria-label': 'Views' });
  const navButtons = new Map<View, HTMLButtonElement>();
  const filters = createFilters(() => void filtered());
  const side = el('div', { class: 'side', id: 'filters', tabindex: -1 }, kinds, el('details', { class: 'more' }, el('summary', {}, 'More filters'), filters.element));

  let current: View = 'memories';
  let brain: BrainView | null = null;
  let catchUp: CatchUp | null = null;
  let notice = '';
  let only: Kind | null = null;
  /** Whether the service keeps what answers were given, lets a memory be called wrong, and counts what lessons changed. */
  let explains = false;
  /** Whether it lets the user correct how a task went. */
  let corrects = false;
  let panel: 'catchup' | 'hits' | 'crowd' | 'memory' | 'answer' | 'none' = 'none';
  /** The answer the window was opened for: its recall id, and the memories it was given. */
  let answer: { id: string; ids: string[] } | null = null;
  let settle: ReturnType<typeof setTimeout> | undefined;

  // ---- drawers, on a narrow window ----
  const drawer = (label: string, node: HTMLElement, cls: string) => {
    const b = button(label, () => { if (narrow()) slide(node, !node.classList.contains('open')); else if (node === detail) showCatchUp(); }, cls);
    b.setAttribute('aria-controls', node.id);
    node.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !narrow() || !node.classList.contains('open')) return;
      slide(node, false);
      b.focus();
    });
    return b;
  };
  const narrow = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches;
  const slide = (node: HTMLElement, open: boolean) => {
    if (open) for (const other of [side, detail]) if (other !== node) other.classList.remove('open');
    node.classList.toggle('open', open);
    if (panel === 'catchup') { if (detail.classList.contains('open')) catchUp?.shown(); else catchUp?.hidden(); }
    filterButton.setAttribute('aria-expanded', String(side.classList.contains('open')));
    catchButton.setAttribute('aria-expanded', String(detail.classList.contains('open')));
    if (open) node.focus({ preventScroll: true });
  };
  const filterButton = drawer('Filters', side, 'only-narrow');
  const catchButton = drawer('Catch up', detail, 'catch-button');
  catchButton.append(badge);
  catchButton.hidden = true;

  // ---- the panel on the right ----
  /** A fresh box per use: an answer that comes late lands in a box that is no longer on the page. */
  function rightBox(open = true): HTMLElement {
    const box = el('div', { class: 'panel' });
    catchUp?.hidden();
    const inside = detail !== document.activeElement && detail.contains(document.activeElement);
    detail.replaceChildren(box);
    if (inside) detail.focus({ preventScroll: true }); // what had the focus is gone: go on from the top of the panel
    detail.scrollTop = 0;
    if (open && narrow()) slide(detail, true);
    return box;
  }
  /** The address names an answer, `#answer=<recall id>`: show what was behind it. */
  function readAddress(): void {
    const id = new URLSearchParams(location.hash.slice(1)).get('answer');
    if (id === (answer?.id ?? null)) return;
    if (!id) { answer = null; if (panel === 'answer') back(); return; }
    answer = { id, ids: [] };
    panel = 'answer';
    if (filters.search.value) { search.value = ''; filters.search.value = ''; void filtered(); }
    void showAnswer(id);
  }
  async function showAnswer(id: string): Promise<void> {
    panel = 'answer';
    const box = rightBox();
    brain?.highlight(answer?.ids ?? []);
    const found = await renderAnswer(box, id, { open: (m) => { brain?.flyTo([m]); openMemory(m); }, changed: nudge, close: () => { showCatchUp(false); if (narrow()) slide(detail, false); } });
    if (answer?.id !== id) return;
    answer.ids = found?.ids ?? [];
    if (panel === 'answer') brain?.highlight(answer.ids);
  }
  function endAnswer(): void {
    if (!answer) return;
    answer = null;
    // Not every host's address can be rewritten in place.
    try { history.replaceState(null, '', location.pathname + location.search); } catch { location.hash = ''; }
    brain?.highlight([]);
  }
  function showCatchUp(open = true): void {
    if (!catchUp) return;
    endAnswer();
    const box = rightBox(open);
    box.append(catchUp.element);
    panel = 'catchup';
    if (!narrow() || detail.classList.contains('open')) catchUp.shown();
  }
  function back(): void {
    brain?.select(null);
    if (showHits()) return;
    if (answer) void showAnswer(answer.id);
    else showCatchUp();
  }
  function openMemory(id: string): void {
    panel = 'memory';
    const box = rightBox();
    if (catchUp) box.append(button('Back', back, 'back'));
    const inner = el('div', {});
    box.append(inner);
    brain?.select(id);
    const again = () => { nudge(); if (current !== 'brain') void show(current); };
    void renderDetail(inner, id, { onNavigate: (to) => { brain?.flyTo([to]); openMemory(to); }, onDeleted: () => { again(); if (catchUp) back(); }, onChanged: again, wrong: explains, proof: explains, correct: corrects });
  }
  async function showList(what: 'hits' | 'crowd', heading: string, ids: string[], note: string, ...extra: HTMLElement[]): Promise<void> {
    panel = what;
    const box = rightBox();
    const items = el('ul', { class: 'catch-list' });
    box.append(...(what === 'hits' ? [] : [button('Back', back, 'back')]), el('h2', {}, heading), el('p', { class: 'muted' }, note), ...extra, items);
    try {
      await brain!.source.titles(ids);
      items.replaceChildren(...ids.map((id) => el('li', {}, (() => {
        const b = button(brain!.source.data.title(id) ?? '…', () => { brain?.flyTo([id]); openMemory(id); }, 'catch-item');
        b.setAttribute('dir', 'auto');
        return b;
      })())));
    } catch (error) { items.replaceChildren(alertBox(error)); }
  }
  function showHits(): boolean {
    const found = filters.search.value.trim() ? brain?.matches(HITS) : null;
    if (!found) return false;
    void showList('hits', `${found.total.toLocaleString()} found`, found.ids, found.total > found.ids.length ? `The ${HITS} best matches are listed.` : 'Best match first.');
    return true;
  }

  // ---- search and filters ----
  search.addEventListener('input', () => { filters.search.value = search.value; filters.element.dispatchEvent(new Event('input')); });
  filters.search.addEventListener('input', () => { search.value = filters.search.value; });
  async function filtered(): Promise<void> {
    if (current === 'memories') void show('memories');
    if (!brain) return;
    try {
      await brain.setFilters(filters.get());
      // Only the list of hits follows the search; a memory being read stays.
      if (current === 'brain' && !showHits() && panel === 'hits') showCatchUp(false);
    } catch (error) { rightBox().append(alertBox(error)); }
  }

  // ---- the views in the middle ----
  async function show(view: View): Promise<void> {
    current = view;
    for (const [v, b] of navButtons) b.setAttribute('aria-current', v === view ? 'page' : 'false');
    main.classList.toggle('view-brain', view === 'brain');
    if (view === 'brain' && brain) {
      main.replaceChildren(brain.element);
      brain.resume();
      return;
    }
    brain?.pause();
    const box = el('div', {});
    main.replaceChildren(...(notice ? [el('p', { class: 'banner', role: 'status' }, notice)] : []), box);
    if (view === 'learning') return renderLearning(box, { open: openMemory });
    if (view === 'rules') return renderRules(box, { onNavigate: openMemory });
    if (view === 'settings') { await renderSettings(box); if (vaults?.settings) box.prepend(vaults.settings); return; }
    if (view === 'timeline') return renderTimeline(box, { onOpenMemory: openMemory });
    if (view === 'compose') return renderCompose(box, { onSaved: openMemory });
    try {
      const f = filters.get();
      // The chosen kind narrows what the filters keep, as it does in the brain.
      const none = only !== null && !!f.kinds?.length && !f.kinds.includes(only);
      const snap = none ? { nodes: [], truncated: false, totalMatching: 0 } : await api.graphSnapshot({ mode: 'full', filters: only ? { ...f, kinds: [only] } : f, limit: 500 });
      const rows = snap.nodes.map((m) => {
        const row = el('button', { type: 'button', class: 'row' },
          el('span', { class: 'row-title', dir: 'auto' }, m.title),
          el('span', m.fromReflection ? { class: 'badge' } : {}, m.fromReflection ? 'from reflection' : ''),
          el('span', { class: 'badge' }, m.kind ?? ''),
          el('span', { class: `badge status-${m.status}` }, m.status ?? ''),
          el('span', { class: 'muted' }, `conf ${(m.confidence ?? 0).toFixed(2)}`));
        row.addEventListener('click', () => openMemory(m.id));
        return el('li', {}, row);
      });
      box.append(el('h2', {}, `Memories (${snap.totalMatching})`));
      if (snap.truncated) box.append(el('p', { class: 'muted' }, `Showing ${snap.nodes.length} of ${snap.totalMatching}. Narrow the filters to see the rest.`));
      box.append(rows.length ? el('ul', { class: 'rows' }, ...rows) : el('p', { class: 'muted' }, 'Nothing matches these filters.'));
    } catch (error) {
      box.append(alertBox(error));
    }
  }

  // ---- the brain and what follows it ----
  /** Something was changed from here: look at once instead of at the next poll. */
  function nudge(): void {
    if (!brain) return;
    brain.source.pause();
    brain.source.watch();
    lookSoon();
  }
  function lookSoon(): void {
    clearTimeout(settle);
    settle = setTimeout(() => void catchUp?.refresh(), SETTLE_MS);
  }
  function countKinds(): void {
    const d = brain?.source.data;
    if (!d) return;
    const n = new Array<number>(d.kinds.length).fill(0);
    for (let i = 0; i < d.count; i += 1) n[d.kind[i]] += d.shown[i];
    const focused = document.activeElement?.getAttribute('data-kind');
    kinds.replaceChildren(...KINDS.map((k) => {
      const b = el('button', { type: 'button', class: 'kind', 'data-kind': k, 'aria-pressed': String(only === k) },
        el('span', { class: `dot kind-${k}`, 'aria-hidden': 'true' }), el('span', {}, KIND_META[k].label), el('span', { class: 'kind-count' }, (n[d.kinds.indexOf(k)] ?? 0).toLocaleString()));
      b.addEventListener('click', () => {
        only = only === k ? null : k;
        for (const other of kinds.querySelectorAll('[data-kind]')) other.setAttribute('aria-pressed', String(other.getAttribute('data-kind') === only));
        brain?.isolate(only);
        if (current === 'memories') void show('memories');
      });
      return b;
    }));
    if (focused) kinds.querySelector<HTMLElement>(`[data-kind="${focused}"]`)?.focus();
  }

  const navItem = (id: View, label: string) => {
    const b = button(label, () => void show(id), 'nav-item');
    navButtons.set(id, b);
    nav.append(b);
  };
  /** Several vaults: another one means starting over with it. */
  let next: (() => void) | undefined;
  const vaults = window.vaultHost ? await mountVaults(window.vaultHost, {
    leave: () => catchUp?.leave(),
    async again() { if (!vaults?.leftOut) end(); next = await boot(); }
  }) : null;
  if (vaults?.leftOut) {
    document.body.append(el('div', { class: 'shell' }, el('header', { class: 'top' }, title, vaults.switcher), el('main', { id: 'main', class: 'view' }, vaults.page)));
    return () => next?.();
  }
  const leave = () => catchUp?.leave();
  window.addEventListener('pagehide', leave);
  document.body.append(
    el('a', { class: 'skip', href: '#main' }, 'Skip to content'),
    el('div', { class: 'shell' },
      el('header', { class: 'top' }, title, vaults?.switcher, nav, search, filterButton, button('New memory', () => void show('compose')), catchButton),
      side, main, detail));

  function end(): void {
    if (next) return next();
    window.removeEventListener('pagehide', leave);
    window.removeEventListener('hashchange', readAddress);
    clearTimeout(settle);
    brain?.dispose();
    catchUp?.dispose();
  }

  let readOnly = false;
  let known = false;
  let reflecting = false;
  let repairs = false;
  try {
    const info = await api.hello({ clientProtocol: PROTOCOL_VERSION });
    title.textContent = `HyperSynapse · ${info.appId}${info.readOnly ? ' · read-only' : ''}`;
    readOnly = info.readOnly;
    known = speaks(info.protocolVersion, 4);
    reflecting = speaks(info.protocolVersion, 5);
    repairs = speaks(info.protocolVersion, 6);
    explains = speaks(info.protocolVersion, 7);
    corrects = speaks(info.protocolVersion, 8);
    if (!known) notice = TOO_OLD;
  } catch (error) {
    notice = String((error as Error)?.message ?? error);
  }
  if (known) navItem('brain', 'Brain');
  navItem('memories', 'Memories');
  if (explains) navItem('learning', 'Learning');
  navItem('timeline', 'Timeline');
  navItem('rules', 'Rules');
  navItem('settings', 'Settings');
  if (!known) { await show('memories'); return end; }

  catchButton.hidden = false;
  brain = createBrainView({
    onOpen: openMemory,
    onCrowd: (ids, zoomIn) => void showList('crowd', `${ids.length} memories here`, ids, 'They sit too close to tell apart. Choose one, or zoom in until they separate.',
      button('Zoom in here', () => { zoomIn(); if (!showHits()) showCatchUp(false); }, 'primary')),
    onClear: () => { if (panel !== 'catchup') back(); else brain?.highlight([]); },
    onUnavailable: (reason) => {
      notice = reason;
      navButtons.get('brain')?.remove();
      navButtons.delete('brain');
      if (current === 'brain') void show('memories');
    },
    onCompose: () => void show('compose'),
    onData: countKinds
  });
  catchUp = createCatchUp({
    readOnly,
    reflecting,
    onOpen: openMemory,
    onList: repairs ? (ids, total) => void showList('crowd', total === 1 ? '1 memory' : `${total.toLocaleString()} memories`, ids,
      total > ids.length ? `The first ${ids.length.toLocaleString()} are listed.` : '') : undefined,
    // Items fade out under the pointer when the panel changes; only what is on show may steer the brain.
    onHighlight: (ids) => { if (panel === 'catchup') brain?.highlight(ids); },
    onFly: (ids) => brain?.flyTo(ids),
    onChanged: nudge,
    onCount: (n) => {
      badge.hidden = n === 0;
      badge.textContent = String(n);
      catchButton.setAttribute('aria-label', n ? `Catch up, ${n} need you` : 'Catch up');
    },
    kindOf: (id) => { const d = brain!.source.data; const i = d.index.get(id); return i === undefined ? undefined : d.kinds[d.kind[i]]; }
  });
  brain.source.onLook(() => void catchUp?.look());
  brain.source.on((c) => {
    if (c.type === 'loaded') {
      void catchUp?.refresh(); // now the kinds of its items are known
      if (panel === 'hits') void filtered(); // the hits so far came from part of the vault
      if (panel === 'answer' && answer) brain?.highlight(answer.ids); // now all its memories have a dot
    } else if (c.type === 'reloaded' || c.type === 'changed' || c.type === 'recalled') lookSoon();
  });
  showCatchUp();
  void catchUp.refresh();
  await show('brain');
  if (explains) { window.addEventListener('hashchange', readAddress); readAddress(); }
  return end;
}

export { fmtDate };

if (import.meta.env?.MODE !== 'test') void boot();
