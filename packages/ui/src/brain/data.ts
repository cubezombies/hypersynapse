import type { Kind, Status } from '@hypersynapse/protocol/constants';
import type { ResultOf } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { position } from './layout.js';
import type { Dots } from './pick.js';

type Page = ResultOf<'brain.page'>;
type VaultEvent = ResultOf<'events.list'>['items'][number];

const PAGE = 10_000;
const BATCH = 200;
const POLL_MS = 2000;
const POLL_LIMIT = 1000;
const RELOAD = new Set<string>(['swept', 'restored', 'imported']);
const TOUCHES = new Set<string>(['written', 'revised', 'archived', 'rule_approved', 'rule_rejected', 'lesson_promoted', 'lesson_demoted', 'wrong_marked', 'wrong_undone', 'wrong_resolved']);

/** The vault as columns, one slot per memory. A slot is never reused: an index stays valid until `cleared` or `reloaded`. */
export interface BrainData extends Dots {
  total: number;
  loaded: boolean;
  error: unknown | null;
  ids: string[];
  index: Map<string, number>;
  bySeq: Map<number, number>;
  kinds: Kind[];
  statuses: Status[];
  kind: Uint8Array;
  status: Uint8Array;
  flags: Uint8Array;
  /** Seconds since 1970; 0 in `lastUsed` means never. */
  created: Float64Array;
  lastUsed: Float64Array;
  /** The galaxy's places; `pos` holds the brain's. */
  posB: Float32Array;
  title(id: string): string | undefined;
}
/** `cleared`: other memories are about to be read, and every index is void. */
export type Change = { type: 'cleared' } | { type: 'page' } | { type: 'loaded' } | { type: 'error' } | { type: 'reloaded' }
  | { type: 'changed'; ids: string[] } | { type: 'recalled'; ids: string[] };

export interface BrainSource {
  readonly data: BrainData;
  load(statuses?: Status[]): Promise<void>;
  retry(): Promise<void>;
  titles(ids: string[]): Promise<void>;
  /** Follow live changes; looks at once. */
  watch(): void;
  /** Stop following, and let a load under way finish. */
  pause(): void;
  /** Stop everything; answers still under way are dropped. */
  stop(): void;
  on(fn: (c: Change) => void): () => void;
  /** Called after every look for news, whether there was any or not. */
  onLook(fn: () => void): () => void;
}

export function createBrainSource(): BrainSource {
  const titles = new Map<string, string | null>(); // null: asked, and gone
  const asking = new Map<string, Promise<void>>();
  const listeners = new Set<(c: Change) => void>();
  const lookers = new Set<() => void>();
  let data = empty(0);
  let statuses: Status[] | undefined;
  let after: number | undefined;
  /** The service's mark for the newest event taken in. */
  let last = '';
  /** Raised whenever answers under way stop being wanted. */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watching = false;
  let polling = false;

  const emit = (c: Change) => { for (const fn of [...listeners]) fn(c); };

  function empty(size: number): BrainData {
    return {
      count: 0, total: 0, loaded: false, error: null, ids: [], index: new Map(), bySeq: new Map(), kinds: [], statuses: [],
      pos: new Float32Array(size * 3), posB: new Float32Array(size * 3), shown: new Uint8Array(size), recalls: new Uint32Array(size),
      kind: new Uint8Array(size), status: new Uint8Array(size), flags: new Uint8Array(size), created: new Float64Array(size), lastUsed: new Float64Array(size),
      title: (id) => titles.get(id) ?? undefined
    };
  }

  function room(d: BrainData, more: number): void {
    const need = d.count + more;
    if (need <= d.shown.length) return;
    const size = Math.max(need, d.shown.length * 2, 256);
    const next = empty(size);
    for (const k of ['pos', 'posB', 'shown', 'recalls', 'kind', 'status', 'flags', 'created', 'lastUsed'] as const) {
      (next[k] as Float32Array).set(d[k] as Float32Array);
      (d as any)[k] = next[k];
    }
  }

  /** Add or update every row of a page; a memory already present keeps its slot. */
  function take(d: BrainData, p: Page): void {
    const c = p.columns;
    d.kinds = p.kinds as Kind[];
    d.statuses = p.statuses as Status[];
    const wanted = new Set<string>(statuses?.length ? statuses : ['active', 'proposed']);
    room(d, c.id.length);
    for (let n = 0; n < c.id.length; n += 1) {
      const id = c.id[n];
      let i = d.index.get(id);
      const fresh = i === undefined;
      if (i === undefined) {
        i = d.count;
        d.count += 1;
        d.ids.push(id);
        d.index.set(id, i);
      }
      d.bySeq.set(c.seq[n], i);
      if (fresh || d.kind[i] !== c.kind[n]) {
        const kind = d.kinds[c.kind[n]];
        d.pos.set(position(id, kind, 'brain'), i * 3);
        d.posB.set(position(id, kind, 'galaxy'), i * 3);
      }
      d.kind[i] = c.kind[n];
      d.status[i] = c.status[n];
      d.flags[i] = c.flags[n];
      d.created[i] = c.createdAt[n];
      d.lastUsed[i] = c.lastUsedAt[n] ?? 0;
      d.recalls[i] = c.recallCount[n];
      d.shown[i] = wanted.has(d.statuses[c.status[n]]) ? 1 : 0;
    }
  }

  const countShown = (d: BrainData) => { let n = 0; for (let i = 0; i < d.count; i += 1) n += d.shown[i]; return n; };

  /** Read the remaining pages into `d`. True when the vault is complete and still wanted. */
  async function pages(d: BrainData, mine: number, onPage: () => void): Promise<boolean> {
    for (;;) {
      const p = await api.brainPage({ after, limit: PAGE, statuses });
      if (mine !== generation) return false;
      take(d, p);
      d.total = p.total;
      if (p.next === null) return true;
      after = p.next;
      onPage();
    }
  }

  const newestEvent = async () => (await api.listEvents({ limit: 1 })).head;

  async function run(mine: number): Promise<void> {
    data.error = null;
    try {
      if (await pages(data, mine, () => emit({ type: 'page' }))) {
        data.loaded = true;
        emit({ type: 'page' });
        emit({ type: 'loaded' });
      }
    } catch (error) {
      if (mine !== generation) return;
      data.error = error;
      emit({ type: 'error' });
    }
  }

  async function load(next?: Status[]): Promise<void> {
    const mine = ++generation;
    statuses = next;
    after = undefined;
    const had = data.count > 0;
    data = empty(0);
    if (had) emit({ type: 'cleared' });
    try {
      // Taken first, so that whatever is written during the load is looked at again afterwards.
      const start = await newestEvent();
      if (mine !== generation) return;
      last = start;
    } catch (error) {
      if (mine !== generation) return;
      data.error = error;
      emit({ type: 'error' });
      return;
    }
    await run(mine);
  }

  /** Everything again, behind the picture on screen, and then swapped in at once. */
  async function reload(): Promise<void> {
    const mine = ++generation;
    after = undefined;
    const fresh = empty(data.count);
    const start = await newestEvent();
    if (mine !== generation || !(await pages(fresh, mine, () => {}))) return;
    fresh.loaded = true;
    titles.clear();
    last = start;
    data = fresh;
    emit({ type: 'reloaded' });
  }

  async function apply(fresh: VaultEvent[]): Promise<void> {
    const mine = generation;
    const touched = new Set<string>();
    const recalled = new Set<string>();
    for (const e of fresh) {
      if (e.type === 'recalled') {
        for (const id of ((e.data as { ids?: string[] })?.ids ?? [])) if (data.index.has(id)) recalled.add(id);
      } else if (e.type === 'reflected') {
        for (const id of ((e.data as { ids?: string[] })?.ids ?? [])) touched.add(id);
      } else if (e.memoryId && (TOUCHES.has(e.type) || e.type === 'deleted')) touched.add(e.memoryId);
    }
    // Recalled memories are read again too: counting here could count a recall the page already held.
    const ids = [...new Set([...touched, ...recalled])];
    for (let n = 0; n < ids.length; n += BATCH) {
      const batch = ids.slice(n, n + BATCH);
      const p = await api.brainPage({ limit: BATCH, ids: batch });
      if (mine !== generation) return;
      const found = new Set(p.columns.id);
      for (const id of batch) {
        if (touched.has(id)) titles.delete(id);
        const i = data.index.get(id);
        if (i !== undefined && !found.has(id)) data.shown[i] = 0;
      }
      take(data, p);
    }
    if (touched.size) {
      data.total = countShown(data);
      emit({ type: 'changed', ids: [...touched] });
    }
    if (recalled.size) emit({ type: 'recalled', ids: [...recalled] });
  }

  async function poll(): Promise<void> {
    if (polling || !data.loaded) return;
    polling = true;
    const mine = generation;
    try {
      const { items, nextCursor, head, reset } = await api.listEvents({ after: last, limit: POLL_LIMIT });
      if (mine !== generation) return;
      if (reset || nextCursor !== null || items.some((e) => RELOAD.has(e.type))) await reload();
      else if (items.length) {
        await apply(items.reverse());
        if (mine === generation) last = head;
      }
    } catch { /* the service is busy or restarting: the next look tries again from the same place */
    } finally {
      polling = false;
    }
  }

  function schedule(ms: number): void {
    clearTimeout(timer);
    timer = undefined;
    if (!watching || document.visibilityState !== 'visible') return;
    timer = setTimeout(() => { void poll().then(() => { if (!watching) return; for (const fn of [...lookers]) fn(); schedule(POLL_MS); }); }, ms);
  }
  const onVisible = () => schedule(0);
  function pause(): void {
    watching = false;
    clearTimeout(timer);
    timer = undefined;
    document.removeEventListener('visibilitychange', onVisible);
  }

  return {
    get data() { return data; },
    load,
    async retry() {
      if (!data.error) return;
      // Nothing was read yet, not even the starting point: begin again.
      if (data.count === 0) return load(statuses);
      await run(++generation);
    },
    async titles(ids) {
      const missing = [...new Set(ids)].filter((id) => !titles.has(id) && !asking.has(id));
      for (let n = 0; n < missing.length; n += BATCH) {
        const batch = missing.slice(n, n + BATCH);
        const task = api.brainTitles({ ids: batch }).then(({ items }) => {
          for (const id of batch) titles.set(id, null);
          for (const t of items) titles.set(t.id, t.title);
        }).finally(() => { for (const id of batch) asking.delete(id); });
        for (const id of batch) asking.set(id, task);
      }
      await Promise.all(new Set(ids.map((id) => asking.get(id)).filter((t) => t !== undefined)));
    },
    watch() {
      if (watching) return;
      watching = true;
      document.addEventListener('visibilitychange', onVisible);
      schedule(0);
    },
    pause,
    stop() {
      pause();
      generation += 1;
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onLook(fn) {
      lookers.add(fn);
      return () => lookers.delete(fn);
    }
  };
}
