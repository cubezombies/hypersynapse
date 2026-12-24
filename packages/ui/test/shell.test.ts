// @vitest-environment jsdom
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { KINDS, STATUSES, PROTOCOL_VERSION } from '@hypersynapse/protocol/constants';
import { mockBridge, eventLog, byText, flush, mem, type } from './fixtures.js';

const gpu = vi.hoisted(() => ({ none: false, dims: [] as number[][], draws: 0 }));
vi.mock('../src/brain/renderer.js', async (original) => ({
  ...(await original()) as any,
  createRenderer: () => (gpu.none ? null : { setDots() {}, updateDots() {}, setDim: (d: Uint8Array) => gpu.dims.push([...d]), setLines() {}, flash() {}, draw() { gpu.draws += 1; }, busy: () => false, dispose() {} })
}));
// What a click on the canvas means is covered elsewhere; here the shell gets the brain's answers directly.
const brains = vi.hoisted(() => ({ made: [] as any[] }));
vi.mock('../src/views/brain.js', async (original) => {
  const real = (await original()) as any;
  return { ...real, createBrainView: (o: any) => { const view = real.createBrainView(o); brains.made.push({ o, view }); return view; } };
});
const { boot } = await import('../src/main.js');

let spy: ReturnType<typeof mockBridge>;
let stop: () => void;
const ids = ['m0', 'm1', 'm2'];
const page = (p: any) => {
  const rows = ids.map((id, i) => ({ id, i })).filter((r) => !p.ids || p.ids.includes(r.id));
  return { kinds: [...KINDS], statuses: [...STATUSES], total: 3, next: null, columns: { seq: rows.map((r) => r.i + 1), id: rows.map((r) => r.id), kind: rows.map((r) => r.i), status: rows.map(() => 0),
    flags: rows.map(() => 0), createdAt: rows.map(() => 1), lastUsedAt: rows.map(() => null), recallCount: rows.map((r) => r.i) } };
};
const calls = (m: string) => spy.mock.calls.filter((c) => c[0] === m);
const text = () => document.body.textContent!;
const until = async (fn: () => unknown) => { for (let i = 0; i < 100; i += 1) { if (fn()) return; await flush(); await new Promise((r) => setTimeout(r, 10)); } throw new Error(`never happened: ${fn}`); };
const nav = (label: string) => byText(document.querySelector('nav')!, 'button', label)!;
async function start(over: any = {}, version: string = PROTOCOL_VERSION) {
  spy = mockBridge({
    hello: { serviceVersion: '0', protocolVersion: version, formatVersion: 3, appId: 'demo', readOnly: false },
    'brain.page': page, 'events.list': { items: [], nextCursor: null }, 'brain.match': { seqs: [2, 3], total: 2 }, 'brain.connections': { links: [], associations: [], total: 0 },
    'brain.titles': (p: any) => ({ items: p.ids.map((id: string) => ({ id, title: `Title ${id}` })) }),
    'catchup.get': { since: new Date().toISOString(), until: new Date().toISOString(), sections: [] }, 'catchup.seen': { ok: true },
    'graph.snapshot': { nodes: [{ id: 'm0', type: 'memory', kind: 'rule', title: 'From the list', confidence: 1, recallCount: 0, status: 'active', trust: 'trusted' }], edges: [], truncated: false, totalMatching: 1 },
    'memory.get': (p: any) => ({ ...mem, id: p.id, title: `Title ${p.id}` }), 'memory.history': { items: [] }, 'links.list': { items: [] },
    'rules.list': { items: [] }, ...over
  });
  stop = await boot() as unknown as () => void;
}
const brain = () => brains.made.at(-1)!;

beforeEach(() => {
  gpu.none = false; gpu.dims = []; brains.made = [];
  window.matchMedia = ((q: string) => ({ matches: q.includes('reduced-motion'), addEventListener() {}, removeEventListener() {} })) as any;
});
afterEach(() => { stop?.(); history.replaceState(null, '', '/'); });

test('opens on the brain with catch up beside it', async () => {
  await start();
  await until(() => text().includes('3 memories'));
  expect(nav('Brain').getAttribute('aria-current')).toBe('page');
  expect(document.querySelector('main canvas')).not.toBeNull();
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('Catch up');
  expect(text()).toContain('HyperSynapse · demo');
  expect(nav('Graph')).toBeFalsy();
});

test('an older service shows the list and says so', async () => {
  await start({}, '1.3.0');
  await until(() => text().includes('From the list'));
  expect(text()).toContain("This app's HyperSynapse is too old for the brain view. Update the app to see it.");
  expect(spy.mock.calls.filter((c) => /^(brain|catchup)\./.test(c[0]))).toEqual([]);
  expect(nav('Brain')).toBeNull();
});

test('without WebGL2 the list takes the centre and catch up still works', async () => {
  gpu.none = true;
  await start();
  await until(() => text().includes('From the list'));
  expect(text()).toContain('The brain needs WebGL2, which is not available here. Showing the list instead.');
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('Catch up');
  expect(calls('catchup.get').length).toBeGreaterThan(0);
});

test('in another view the brain stops drawing, but its counts and the badge follow the vault', async () => {
  const events: any[] = [];
  let need = 0;
  await start({ 'events.list': eventLog(() => events), 'catchup.get': () => ({ since: new Date().toISOString(), until: new Date().toISOString(), sections: need ? [{ id: 'needs_you', total: need, items: [] }] : [] }) });
  await until(() => brain().view.source.data.loaded);
  nav('Rules').click();
  await until(() => text().includes('No active rules.'));
  const count = () => document.querySelector('[data-kind=rule] .kind-count')!.textContent;
  expect(count()).toBe('1');
  const drawn = gpu.draws;
  ids.push('m9'); // the fourth memory: its kind comes from its place in the list
  need = 1;
  events.unshift({ id: 'E1', at: new Date().toISOString(), type: 'written', memoryId: 'm9', data: {} });
  for (let i = 0; i < 60 && document.querySelector('.count')!.textContent !== '1'; i += 1) await new Promise((r) => setTimeout(r, 100));
  expect(document.querySelector('.count')!.textContent).toBe('1');
  expect([...document.querySelectorAll('.kind-count')].map((c) => Number(c.textContent)).reduce((a, b) => a + b, 0)).toBe(4);
  expect(gpu.draws).toBe(drawn);
  ids.pop();
  nav('Brain').click();
  await until(() => gpu.draws > drawn);
  expect(brains.made).toHaveLength(1); // the same brain, still loaded
  expect(calls('brain.page').filter((c) => !(c[1] as any).ids)).toHaveLength(1);
});

test('an answer for a view that was left is dropped', async () => {
  let answer!: () => void;
  await start({ 'rules.list': () => new Promise((r) => { answer = () => r({ items: [] }); }) });
  nav('Rules').click();
  await until(() => answer);
  nav('Memories').click();
  await until(() => text().includes('From the list'));
  answer();
  await flush(); await flush();
  expect(document.querySelector('main')!.textContent).not.toContain('No active rules.');
});

test('search is shared between the top bar and the filters, and lists its hits', async () => {
  await start();
  await until(() => brain().view.source.data.loaded);
  const top = document.querySelector<HTMLInputElement>('header input[type="search"]')!;
  const side = document.querySelector<HTMLInputElement>('#f-search')!;
  type(top, 'zebra');
  expect(side.value).toBe('zebra');
  await until(() => document.querySelector('aside.detail h2')?.textContent === '2 found');
  expect(text()).toContain('Best match first.');
  expect([...document.querySelectorAll('aside.detail .catch-item')].map((b) => b.textContent)).toEqual(['Title m1', 'Title m2']); // as the service ranked them
  expect((calls('brain.match').at(-1) as any)[1].filters.search).toBe('zebra');
  type(side, '');
  expect(top.value).toBe('');
  await until(() => document.querySelector('aside.detail h2')?.textContent === 'Catch up');
});

test('a memory opened right after clearing the search stays open', async () => {
  await start();
  await until(() => brain().view.source.data.loaded);
  const top = document.querySelector<HTMLInputElement>('header input[type="search"]')!;
  type(top, 'zebra');
  await until(() => document.querySelector('aside.detail h2')?.textContent === '2 found');
  type(top, '');
  brain().o.onOpen('m1');
  await new Promise((r) => setTimeout(r, 400));
  expect(document.querySelector('aside.detail')!.textContent).toContain('Title m1');
});

test('a dot opens its memory, and Back returns to catch up', async () => {
  await start();
  await until(() => brain().view.source.data.loaded);
  brain().o.onOpen('m1');
  await until(() => document.querySelector('aside.detail')!.textContent!.includes('Title m1'));
  byText(document.body, 'button', 'Back')!.click();
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('Catch up');
  expect(brain().view.source.data.loaded).toBe(true);
});

test('clicking a crowd lists its memories with Zoom in here', async () => {
  await start();
  await until(() => brain().view.source.data.loaded);
  const zoomIn = vi.fn();
  brain().o.onCrowd(['m2', 'm0'], zoomIn);
  await until(() => text().includes('Title m0'));
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('2 memories here');
  byText(document.body, 'button', 'Zoom in here')!.click();
  expect(zoomIn).toHaveBeenCalled();
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('Catch up');
});

test('undoing a sweep makes the brain look at once', async () => {
  const swept = { since: new Date().toISOString(), until: new Date().toISOString(), sections: [{ id: 'tidied', total: 1, items: [{ type: 'archived', at: new Date().toISOString(), memoryIds: ['m1'], count: 1, undo: { sweepId: 'S' } }] }] };
  await start({ 'catchup.get': swept, 'housekeeping.undo': { restored: 1 } });
  await until(() => byText(document.body, 'button', 'Undo') && brain().view.source.data.loaded);
  await flush();
  const n = calls('events.list').length;
  byText(document.body, 'button', 'Undo')!.click();
  await flush(); await flush();
  await new Promise((r) => setTimeout(r, 50));
  expect(calls('events.list').length).toBe(n + 1);
});

test('kinds are counted, and one can be looked at alone', async () => {
  await start();
  await until(() => brain().view.source.data.loaded);
  await until(() => document.querySelector('.kinds button'));
  const rules = [...document.querySelectorAll<HTMLButtonElement>('.kinds button')].find((b) => b.textContent!.startsWith('Rules'))!;
  expect(rules.textContent).toBe('Rules1');
  rules.click();
  expect(rules.getAttribute('aria-pressed')).toBe('true');
  expect(gpu.dims.at(-1)!.slice(0, 3)).toEqual([0, 1, 1]);
  rules.click();
  expect(rules.getAttribute('aria-pressed')).toBe('false');
});

test('the badge shows how much needs you', async () => {
  await start({ 'catchup.get': { since: new Date().toISOString(), until: new Date().toISOString(), sections: [{ id: 'needs_you', total: 3, items: [{ type: 'rule_proposed', at: new Date().toISOString(), memoryIds: ['m0'], count: 1 }] }] } });
  await until(() => document.querySelector('header .count')?.textContent === '3');
  expect(document.querySelector('header .count')!.parentElement!.getAttribute('aria-label')).toBe('Catch up, 3 need you');
});

test('news that came while a memory was open is not recorded as seen', async () => {
  const base = Date.now();
  let looks = 0;
  const events: any[] = [];
  await start({ 'events.list': eventLog(() => events), 'catchup.get': () => ({ since: new Date(base).toISOString(), until: new Date(base + 1000 * looks++).toISOString(), sections: [] }) });
  await until(() => text().includes('3 memories') && looks >= 2);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 60_000);
  const shown = new Date(base + 1000 * (looks - 1)).toISOString();
  brain().o.onOpen('m1');
  const before = looks;
  brain().o.onOpen('m2');
  clock.mockReturnValue(base + 120_000);
  await until(() => document.querySelector('aside.detail')!.textContent!.includes('Title m2'));
  events.unshift({ id: 'E1', at: new Date(base).toISOString(), type: 'written', memoryId: 'm0', data: {} }); // Catch up looks again, unseen
  for (let i = 0; i < 50 && looks === before; i += 1) await new Promise((r) => setTimeout(r, 100));
  expect(looks).toBeGreaterThan(before);
  window.dispatchEvent(new Event('pagehide'));
  clock.mockRestore();
  expect(calls('catchup.seen').map((c) => c[1])).toEqual([{ until: shown }]);
});

test('a search keeps its hits when a status is ticked, and grows as more of the vault is read', async () => {
  let more: (() => void) | null = null;
  const part = (p: any) => { const r: any = page({ ids: p.after ? ['m2'] : ['m0', 'm1'] }); r.next = p.after ? null : 2; return r; };
  let first = true;
  await start({
    'brain.match': async () => { await new Promise((r) => setTimeout(r, 10)); return { seqs: [2, 3], total: 2 }; },
    'brain.page': (p: any) => (first && p.after ? new Promise((r) => { more = () => { first = false; r(part(p)); }; }) : part(p))
  });
  await until(() => more);
  type(document.querySelector<HTMLInputElement>('.top-search')!, 'title');
  await until(() => text().includes('1 found'));
  more!();
  await until(() => text().includes('2 found'));
  document.querySelector<HTMLInputElement>('input[name=status][value=archived]')!.click();
  await until(() => calls('brain.page').length > 2);
  await new Promise((r) => setTimeout(r, 400));
  expect(document.querySelector('aside.detail h2')!.textContent).toBe('2 found');
});

test('a chosen kind also holds in the list', async () => {
  await start();
  await until(() => text().includes('3 memories'));
  nav('Memories').click();
  await until(() => text().includes('From the list'));
  document.querySelector<HTMLElement>('[data-kind=skill]')!.click();
  await until(() => calls('graph.snapshot').length === 2);
  expect((calls('graph.snapshot').at(-1)![1] as any).filters.kinds).toEqual(['skill']);
  document.querySelector<HTMLElement>('[data-kind=skill]')!.click();
  await until(() => calls('graph.snapshot').length === 3);
  expect((calls('graph.snapshot').at(-1)![1] as any).filters.kinds).toBeUndefined();
});

test('the keyboard keeps its place when the panel changes what it shows', async () => {
  const item = { type: 'written', at: new Date().toISOString(), memoryIds: ['m1'], count: 1 };
  await start({ 'catchup.get': { since: new Date().toISOString(), until: new Date().toISOString(), sections: [{ id: 'learned', total: 1, items: [item] }] } });
  await until(() => document.querySelector('.catch-item'));
  const panel = document.querySelector('aside.detail')!;
  const press = (b: HTMLElement) => { b.focus(); b.click(); };
  press(document.querySelector<HTMLElement>('.catch-item')!);
  await until(() => panel.textContent!.includes('Title m1'));
  expect(document.activeElement).toBe(panel);
  press(byText(panel, 'button', 'Back')!);
  expect(panel.querySelector('h2')!.textContent).toBe('Catch up');
  expect(document.activeElement).toBe(panel);
  const search = document.querySelector<HTMLInputElement>('.top-search')!;
  search.focus();
  type(search, 'title');
  await until(() => text().includes('2 found'));
  expect(document.activeElement).toBe(search); // typing goes on
});

test('reflection is asked about only when the service knows it', async () => {
  const running = { enabled: true, running: true, today: 1, perDay: 10, sessionId: 'S' };
  await start({ 'reflection.status': running });
  await until(() => text().includes('Reflecting now'));
  stop();
  await start({ 'reflection.status': running }, '1.4.0');
  await until(() => brain().view.source.data.loaded);
  await new Promise((r) => setTimeout(r, 100));
  expect(calls('reflection.status')).toEqual([]);
});

test('the plain list says what came from reflection', async () => {
  gpu.none = true;
  await start({ 'graph.snapshot': { nodes: [{ id: 'm0', type: 'memory', kind: 'lesson', title: '<b>x</b>', confidence: 0.3, status: 'active', trust: 'untrusted', fromReflection: true }], edges: [], truncated: false, totalMatching: 1 } });
  await until(() => text().includes('<b>x</b>'));
  expect(document.querySelector('.row')!.textContent).toContain('from reflection');
});

const explained = { 'recall.explain': (p: any) => ({ at: new Date(0).toISOString(), items: p.recallId === 'R1' ? [{ id: 'm1', role: 'memory', how: 'words', title: 'Title m1', kind: 'goal', status: 'active', changedSince: false }] : [] }) };
const heading = () => document.querySelector('aside.detail h2')?.textContent;
const lit = () => (gpu.dims.at(-1) ?? []).slice(0, ids.length);

test('opened for an answer, only its memories stand out, and closing it gives the brain back', async () => {
  location.hash = '#answer=R1';
  await start(explained);
  await until(() => heading() === 'What the app had in mind' && text().includes('3 memories'));
  await until(() => new Set(lit()).size > 1);
  const alone = lit();
  expect(alone.filter((d) => d === alone[1])).toHaveLength(1);
  byText(document.querySelector('aside.detail')!, 'button', 'Close')!.click();
  await until(() => heading() === 'Catch up' && new Set(lit()).size === 1);
  expect(location.hash).toBe('');
});

test('a memory opened from an answer leads back to it, and a new address shows the other answer', async () => {
  location.hash = '#answer=R1';
  await start(explained);
  await until(() => document.querySelector('.answer .catch-item'));
  document.querySelector<HTMLElement>('.answer .catch-item')!.click();
  await until(() => document.querySelector('aside.detail')!.textContent!.includes('Each value has one owner.'));
  byText(document.querySelector('aside.detail')!, 'button', 'Back')!.click();
  await until(() => heading() === 'What the app had in mind');
  location.hash = '#answer=R2';
  await until(() => text().includes('The app had no memory in mind for this answer.'));
  location.hash = '';
  await until(() => heading() === 'Catch up');
});

test('an answer that is forgotten leaves the brain as it is', async () => {
  location.hash = '#answer=old';
  await start({ 'recall.explain': () => { throw new Error('nothing is known about this answer any more'); }, 'settings.get': { items: [] } });
  await until(() => text().includes('It keeps that for 90 days.') && text().includes('3 memories'));
  expect(new Set(lit()).size).toBe(1);
});

test('a service that keeps no answers is not asked about one', async () => {
  location.hash = '#answer=R1';
  await start(explained, '1.6.0');
  await until(() => heading() === 'Catch up' && text().includes('3 memories'));
  expect(calls('recall.explain')).toEqual([]);
});

const hostOf = (items: any[], current = items[0].id) => {
  const host = { current, items, vaults: vi.fn(async () => ({ current: host.current, items: structuredClone(host.items) })), choose: vi.fn(async ({ id }: { id: string }) => { host.current = id; }),
    change: vi.fn(async (c: any) => { const v = host.items.find((x) => x.id === c.id); if (c.name) v.name = c.name; if (c.leftOut !== undefined) v.leftOut = c.leftOut; }) };
  (window as any).vaultHost = (method: 'vaults' | 'choose' | 'change', params: any) => (host[method] as any)(params);
  return host;
};
const choice = () => document.querySelector<HTMLSelectElement>('#vault-choice')!;

test('without several vaults there is nothing to choose', async () => {
  await start();
  expect(choice()).toBeNull();
});

test('choosing another project starts over with it; ending afterwards ends the new one', async () => {
  const host = hostOf([{ id: 'everywhere', name: 'Everywhere', fixed: true }, { id: 'a', name: 'shop' }]);
  await start();
  expect(document.querySelector('label[for="vault-choice"]')!.textContent).toBe('Project');
  expect([...choice().options].map((o) => o.text)).toEqual(['Everywhere', 'shop']);
  choice().value = 'a';
  choice().dispatchEvent(new Event('change'));
  await until(() => calls('hello').length === 2 && choice()?.value === 'a' && !document.body.inert);
  expect(host.choose).toHaveBeenCalledWith({ id: 'a' });
  expect(document.querySelectorAll('.shell')).toHaveLength(1);
  delete (window as any).vaultHost;
});

test('a project can be renamed and left out, everywhere cannot; one left out is not read', async () => {
  const host = hostOf([{ id: 'a', name: 'shop' }, { id: 'everywhere', name: 'Everywhere', fixed: true }]);
  await start({ 'settings.get': { items: [{ key: 'backup.enabled', value: true, source: 'builtin' }] }, 'housekeeping.status': { lastRun: null, nextRunAt: null, warnings: [] }, 'backup.list': { items: [] } });
  nav('Settings').click();
  await until(() => byText(document, 'button', 'Leave this project out'));
  byText(document, 'button', 'Leave this project out')!.click();
  await until(() => text().includes('shop is left out'));
  const asked = spy.mock.calls.length;
  await flush();
  expect(spy.mock.calls.length).toBe(asked);
  byText(document, 'button', 'Take it back in')!.click();
  await until(() => document.querySelector('nav'));
  expect(host.change.mock.calls).toEqual([[{ id: 'a', leftOut: true }], [{ id: 'a', leftOut: false }]]);
  delete (window as any).vaultHost;
});

test('a project that cannot be opened leaves the old one in place and says so', async () => {
  const host = hostOf([{ id: 'a', name: 'shop' }, { id: 'b', name: 'mill' }]);
  host.choose.mockRejectedValue(new Error('the hub is gone'));
  await start();
  choice().value = 'b';
  choice().dispatchEvent(new Event('change'));
  await until(() => document.querySelector('.vaults [role="alert"]'));
  expect([choice().value, !!document.body.inert, calls('hello').length]).toEqual(['a', false, 1]);
  delete (window as any).vaultHost;
});
