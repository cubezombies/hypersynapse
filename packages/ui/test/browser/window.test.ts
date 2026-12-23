import { test, expect, describe, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { KINDS, PROTOCOL_VERSION } from '@hypersynapse/protocol';
import { freshDir } from '../../../service/test/helpers.js';
import { vaultCtx } from '../../../service/test/memHarness.js';
import { registerHandlers } from '../../../service/src/handlers.js';
import { createCoreHandlers } from '../../../service/src/rpc/core.js';
import { createDispatcher, type Ctx } from '../../../service/src/rpc/dispatch.js';
import { writeMemory } from '../../../service/src/memory/memories.js';
import { writeExperience } from '../../../service/src/learning/experiences.js';
import { answerTask } from '../../../service/src/reflection/answers.js';
import { recordTask } from '../../../service/src/reflection/ledger.js';
import { loadCandidates } from '../../../service/src/reflection/pool.js';
import { takeCheckedBackup } from '../../../service/src/backup/backups.js';
import { recall } from '../../../service/src/recall/recall.js';
import { project, type Camera } from '../../src/brain/camera.js';
import { position } from '../../src/brain/layout.js';
import { newId } from '../../../service/src/ids.js';
import type { OpenVault } from '../../../service/src/store/db.js';
import { openOrRepair } from '../../../service/src/repair/repair.js';
import { closeSync, openSync, writeSync } from 'node:fs';
import { findBrowser, openWindow, type Page } from './driver.js';

const HEADING = `document.querySelector('aside.detail h2')?.textContent`;
const UI = resolve(import.meta.dirname, '..', '..');
const browser = findBrowser();
if (!browser) console.warn('No Edge or Chrome found (set HYPERSYNAPSE_BROWSER): the real-window tests are skipped.');

describe.skipIf(!browser)('in a real browser', () => {
  let dist: string;
  let vault: OpenVault;
  let ctx: Ctx;
  let page: Page;
  const call = async (method: string, params: unknown) => {
    const r: any = await createDispatcher({ ...createCoreHandlers({ requestShutdown: () => {} }), ...registerHandlers() }, ctx)({ jsonrpc: '2.0', id: 1, method, params });
    if (r.error) throw new Error(r.error.message); // the code is lost on purpose, as in Electron
    return r.result;
  };

  beforeAll(async () => {
    dist = freshDir('ui');
    await build({ configFile: resolve(UI, 'vite.config.ts'), logLevel: 'error', build: { outDir: dist, emptyOutDir: true,
      rollupOptions: { input: [resolve(UI, 'index.html'), resolve(UI, 'test/browser/renderer.html')] } } });
    ({ vault, ctx } = vaultCtx('demo-assistant'));
    const kinds = ['lesson', 'knowledge', 'skill', 'episode', 'goal'] as const;
    for (let i = 0; i < 40; i += 1) writeMemory(ctx, { kind: kinds[i % 5], title: `Demo memory ${i}`, body: `Body number ${i}`, origin: 'user', trust: 'trusted' });
  }, 60_000);
  afterEach(async () => { const p = page; await p?.close(); expect(p?.errors).toEqual([]); });
  afterAll(() => vault?.close());

  test('the renderer draws dots in both themes and recovers from a lost context', async () => {
    page = await openWindow({ dist, path: 'test/browser/renderer.html', call });
    await page.until('window.frame');
    for (const theme of ['dark', 'light']) {
      const all = await page.eval(`frame({ theme: '${theme}' })`);
      expect(all).toBeGreaterThan(200);
      expect(await page.eval(`hide(), frame({ theme: '${theme}' })`)).toBeLessThan(all / 2); // only the two lines are left
      await page.eval('show()');
    }
    expect(await page.eval('frame({ morph: 1 })')).toBeGreaterThan(200);
    expect(await page.eval('hide(), frame({ outline: 1 }) - frame()')).toBeGreaterThan(200);
    await page.eval('show()');
    expect(await page.eval('frame({ now: 1.7e9 })')).toBeLessThan(await page.eval('frame()'));
    const calm = await page.eval('frame()');
    expect(await page.eval('flash(), frame()')).toBeGreaterThan(calm);
    expect(await page.eval('glError()')).toBe(0);
    const before = await page.eval<number>('frame()');
    await page.eval('breakIt(), new Promise((r) => setTimeout(r, 50)).then(() => grow())'); // changes while it is gone
    await page.until('lost.length === 1 && lost[0] === false');
    expect(await page.eval('frame()')).toBeGreaterThan(before * 1.2);
  }, 30_000);

  test('a graphics context that never comes back is reported after a few seconds', async () => {
    page = await openWindow({ dist, path: 'test/browser/renderer.html', call });
    await page.until('window.frame');
    await page.eval('breakForGood()');
    await new Promise((r) => setTimeout(r, 2000));
    expect(await page.eval('lost')).toEqual([]);
    await page.until('lost.length === 1 && lost[0] === true');
  }, 30_000);

  /** Where a memory's dot is on the page, once the picture stands still. */
  async function spot(id: string, kind: string): Promise<{ x: number; y: number; depth: number }> {
    const at = await page.until(`(() => { const c = document.querySelector('.brain-canvas'); if (!c?.dataset.camera) return null; const r = c.getBoundingClientRect(); return { camera: c.dataset.camera, x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const [yaw, pitch, x, y, zoom] = at.camera.split(',').map(Number);
    const out = new Float32Array(3);
    project({ yaw, pitch, x, y, zoom } as Camera, { w: at.w, h: at.h }, ...position(id, kind as any, 'brain'), out);
    return { x: at.x + out[0], y: at.y + out[1], depth: out[2] };
  }
  const demo = (n: number) => ctx.db.prepare('SELECT id, kind FROM memories WHERE title = ?').get(`Demo memory ${n}`) as { id: string; kind: string };
  const open = async (over: Partial<Parameters<typeof openWindow>[0]> = {}) => {
    page = await openWindow({ dist, call, reducedMotion: true, ...over });
    await page.until(`document.body.innerText.includes('40 memories')`);
  };
  const search = async (text: string) => {
    await page.eval(`(() => { const s = document.querySelector('header input[type=search]'); s.value = ${JSON.stringify(text)}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  };

  test('the built window opens on the brain under its own CSP with no errors', async () => {
    await open({ reducedMotion: false });
    expect(await page.eval(`document.body.innerText`)).toContain('demo-assistant');
    expect(await page.eval(HEADING)).toBe('Catch up');
    expect((await call('hello', { clientProtocol: PROTOCOL_VERSION }) as any).protocolVersion).toBe(PROTOCOL_VERSION);
  }, 30_000);

  test('clicking a dot opens that memory', async () => {
    await open();
    const { id, kind } = demo(7);
    await search('Demo memory 7');
    await page.until(`${HEADING}?.endsWith('found')`);
    await page.eval(`[...document.querySelectorAll('.catch-item')].find((b) => b.textContent === 'Demo memory 7').click()`);
    await page.until(`document.querySelector('.brain-zoom').textContent !== '1×'`);
    await search('');
    await page.until(`document.querySelector('aside.detail').innerText.includes('Body number 7')`);
    await page.eval(`document.querySelector('.back').click()`);
    await page.until(`${HEADING} === 'Catch up'`);
    const p = await spot(id, kind);
    await page.click(p.x, p.y);
    await page.until(`document.querySelector('aside.detail').innerText.includes('Body number 7')`);
    // The cleared search settles a moment later and must not take the memory away again.
    await new Promise((r) => setTimeout(r, 400));
    expect(await page.eval(`document.querySelector('aside.detail').innerText`)).toContain('Body number 7');
  }, 30_000);

  test('the Learning view and the proof card, in both themes', async () => {
    const [was, wasVault] = [ctx, vault];
    ({ vault, ctx } = vaultCtx('demo-assistant'));
    try {
      let clock = Date.parse('2026-11-02T09:00:00Z');
      ctx.now = () => new Date(clock += 7 * 3_600_000);
      const tasks = (titles: string[], count: number, bad: number) => Array.from({ length: count }, (_, i) =>
        writeExperience(ctx, { situation: titles[i % titles.length], approach: '', outcome: i < bad ? 'failure' : 'success' }).memory.id);
      const learn = (title: string, body: string, about: string[], before: [number, number], since: [number, number]) => {
        const old = tasks(about, ...before);
        const { id } = writeMemory(ctx, { kind: 'lesson', title, body, origin: 'model', trust: 'untrusted' }).memory;
        for (const t of [...old, ...tasks(about, ...since)]) ctx.db.prepare("INSERT INTO task_matches VALUES(?, ?, 1, 'model', ?)").run(id, t, ctx.now().toISOString());
        return id;
      };
      learn('Rebuild native modules after an Electron upgrade', 'A reinstall reuses the old binary. Run the rebuild step instead.', ['Module version mismatch after the upgrade', 'The app does not start since the new Electron'], [4, 3], [11, 1]);
      learn('Ask about the budget before suggesting hotels', 'The first list was always too expensive.', ['Plan a weekend in Lisbon', 'Find a hotel near the fair'], [5, 2], [6, 2]);
      learn('Read the whole error before searching for it', 'The cause is often in the last line.', ['The build fails with a long trace'], [1, 1], [0, 0]);
      const pictures = process.env.HYPERSYNAPSE_PICTURES;
      for (const [theme, width] of [['dark', 1280], ['light', 400]] as const) {
        page = await openWindow({ dist, call, reducedMotion: true, theme, width });
        await page.until(`[...document.querySelectorAll('nav button')].some((b) => b.textContent === 'Learning')`);
        await page.eval(`[...document.querySelectorAll('nav button')].find((b) => b.textContent === 'Learning').click()`);
        expect(await page.until(`document.querySelector('.learn-summary')?.textContent`)).toBe('3 lessons: 1 with less trouble since, 1 with no clear change, 1 too early to say.');
        expect(await page.eval('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
        if (pictures) await page.screenshot(join(pictures, `learning-${theme}.png`));
        await page.eval(`document.querySelector('.learn-title').click()`);
        await page.until(`document.querySelectorAll('.proof-square').length === 15`);
        const [w, h] = await page.eval<[number, number]>(`(() => { const r = document.querySelector('.proof-square').getBoundingClientRect(); return [r.width, r.height]; })()`);
        expect(Math.min(w, h)).toBeGreaterThanOrEqual(24);
        await page.eval(`document.querySelector('.proof').scrollIntoView()`);
        expect(await page.eval('document.querySelector("aside.detail").scrollWidth <= document.querySelector("aside.detail").clientWidth')).toBe(true);
        if (pictures) await page.screenshot(join(pictures, `proof-${theme}.png`));
        if (theme === 'dark') await page.close();
      }
    } finally { vault.close(); [ctx, vault] = [was, wasVault]; }
  }, 60_000);

  test('an answer lights its memories', async () => {
    const words = ['Demo memory 7', 'Demo memory 12'];
    const { recallId } = recall(ctx, { query: '7 12', limit: 2 });
    const pictures = process.env.HYPERSYNAPSE_PICTURES;
    for (const [theme, width] of [['dark', 1280], ['light', 400]] as const) {
      await open({ path: `index.html#answer=${recallId}`, theme, width });
      await page.until(`${HEADING} === 'What the app had in mind'`);
      const listed = await page.until<string[]>(`(() => { const l = [...document.querySelectorAll('.answer .catch-item > span:first-child')].map((s) => s.textContent); return l.length ? l : null; })()`);
      expect(listed).toEqual(expect.arrayContaining(words));
      // With something in front, only its dots are named.
      const named = `[...document.querySelectorAll('.brain-label')].filter((l) => getComputedStyle(l).visibility !== 'hidden' && l.textContent).map((l) => l.textContent)`;
      if (width > 900) {
        await page.until(`${named}.length > 0`);
        for (const n of await page.eval<string[]>(named)) expect(listed).toContain(n);
      }
      expect(await page.eval('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
      if (pictures) await page.screenshot(join(pictures, `answer-${theme}.png`));
      await page.eval(`document.querySelector('.answer .actions button').click()`);
      await page.until(`document.querySelector('.wrong textarea')?.value.startsWith('Body number')`);
      expect(await page.eval('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
      if (pictures) await page.screenshot(join(pictures, `wrong-${theme}.png`));
      if (theme === 'dark') await page.close();
    }
  }, 30_000);

  test('the keyboard alone opens a memory', async () => {
    await open();
    for (let i = 0; i < 60 && !(await page.eval(`document.activeElement.classList.contains('brain-canvas')`)); i += 1) await page.key('Tab');
    await page.key('Enter');
    await page.until(`document.activeElement.getAttribute('role') === 'listbox' && document.querySelectorAll('[role=option]').length > 1`);
    await page.until(`!document.querySelector('[role=option]').textContent.includes('…')`);
    await page.key('ArrowDown');
    const chosen = await page.eval(`document.querySelector('[role=option][aria-selected=true]').textContent`);
    await page.key('Enter');
    const n = /Demo memory (\d+)/.exec(chosen)![1];
    await page.until(`document.querySelector('aside.detail').innerText.includes('Body number ${n}')`);
  }, 30_000);

  test('a recall lights up within 3 s', async () => {
    await open();
    await page.until(`document.querySelector('.brain-canvas').dataset.camera`);
    const before = await page.screenshot();
    recall(ctx, { query: 'Demo memory 9', tokenBudget: 1000 });
    await page.until(`document.querySelector('.brain-canvas').dataset.camera === undefined`, 3000);
    expect((await page.screenshot()).equals(before)).toBe(false);
  }, 30_000);

  test('light theme and reduced motion draw, and nothing moves when idle', async () => {
    await open({ theme: 'light' });
    await page.until(`document.querySelector('.brain-canvas').dataset.camera`);
    await new Promise((r) => setTimeout(r, 1200));
    const a = await page.screenshot();
    await new Promise((r) => setTimeout(r, 1000));
    expect((await page.screenshot()).equals(a)).toBe(true);
    expect(await page.eval(`getComputedStyle(document.body).backgroundColor`)).toBe('rgb(248, 250, 252)');
  }, 30_000);

  test('without WebGL the list appears', async () => {
    page = await openWindow({ dist, call, before: `HTMLCanvasElement.prototype.getContext = new Proxy(HTMLCanvasElement.prototype.getContext, { apply: (f, self, args) => (args[0] === 'webgl2' ? null : Reflect.apply(f, self, args)) });` });
    await page.until(`document.body.innerText.includes('Memories (40)')`);
    expect(await page.eval('document.body.innerText')).toContain('The brain needs WebGL2');
  }, 30_000);

  test('a 700 px wide window has no sideways scroll, and its drawers open and close', async () => {
    await open({ width: 700, height: 800 });
    expect(await page.eval('document.documentElement.scrollWidth')).toBe(700);
    const x = `document.querySelector('aside.detail').getBoundingClientRect().right`;
    await page.until(`${x} <= 700`); // Catch up starts open
    await page.key('Escape');
    await page.until(`getComputedStyle(document.querySelector('aside.detail')).visibility === 'hidden'`);
    expect(await page.eval('document.activeElement.textContent')).toContain('Catch up');
    expect(await page.eval('document.documentElement.scrollWidth')).toBe(700);
  }, 30_000);

  /** A vault of `n` memories opened in the window: how long until the first dots, and until all of them. */
  async function openBig(n: number): Promise<{ ids: string[]; first: number; all: number; gpu: string }> {
    const big = vaultCtx('demo-assistant');
    small = { vault, ctx };
    ({ vault, ctx } = big);
    const now = Date.now();
    const insert = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
      VALUES(?, ?, ?, ?, '[]', 'active', 'model', 'untrusted', 0.5, NULL, ?, ?, 'demo-assistant', ?)`);
    const ids: string[] = [];
    ctx.db.exec('BEGIN');
    for (let i = 0; i < n; i += 1) {
      const id = newId(), at = new Date(now - (n - i) * 60_000).toISOString();
      ids.push(id);
      insert.run(id, KINDS[i % KINDS.length], `Big memory ${i}`, `Body number ${i}.`, at, at, at);
    }
    ctx.db.exec('COMMIT');
    let asked = 0;
    page = await openWindow({ dist, reducedMotion: true, call: (m, p) => { if (m === 'brain.page') asked ||= Date.now(); return call(m, p); } });
    const text = `(document.querySelector('.brain-status')?.textContent ?? '')`;
    await page.until(`/^Loading [1-9]|memories$/.test(${text})`, 20_000);
    const first = Date.now() - asked;
    await page.until(`${text} === '${n.toLocaleString('en-US')} memories'`, 40_000);
    const all = Date.now() - asked;
    const gpu = await page.eval(`(() => { const g = document.createElement('canvas').getContext('webgl2'); const e = g.getExtension('WEBGL_debug_renderer_info'); return String(g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER)); })()`);
    console.log(`${n} memories: first dots after ${first} ms, all after ${all} ms, drawn by ${gpu}`);
    return { ids, first, all, gpu };
  }
  let small: { vault: OpenVault; ctx: Ctx } | null = null;
  const closeBig = () => { if (small) { vault.close(); ({ vault, ctx } = small); small = null; } };
  afterEach(closeBig);

  /** Keep a picture to look at, when SHOTS names a folder. */
  const shot = async (name: string) => {
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, { recursive: true });
    writeFileSync(join(process.env.SHOTS, `${name}.png`), await page.screenshot());
  };

  test.each(['dark', 'light'] as const)('what reflection found is shown, undone and settled without a reload (%s)', async (theme) => {
    const own = vaultCtx('demo-assistant');
    small = { vault, ctx };
    ({ vault, ctx } = own);
    const add = (title: string, kind: 'episode' | 'knowledge' | 'lesson' = 'knowledge') => writeMemory(ctx, { kind, title, body: `About ${title}.`, origin: 'model', trust: 'untrusted' }).memory.id;
    const reflect = (finder: any, ids: string[], answer: any) => answerTask(ctx, { taskId: recordTask(ctx, { finder, sessionId: 'S1', members: loadCandidates(ctx, ids) }), answer });
    const builds = [add('Release build failed after a branch switch', 'episode'), add('Build passed once the cache was cleared', 'episode')];
    reflect('repeated_trouble', builds, { type: 'lesson', title: 'Clear the cache before a release build', body: 'Stale files broke it twice.', sources: builds, reason: 'Both builds failed on stale files, and clearing the cache fixed them.' });
    const frost = [add('Frost dates'), add('Planting reminders')];
    reflect('used_together', frost, { type: 'connection', from: frost[0], to: frost[1], link: 'related', reason: 'A reminder is only right if the frost date is.' });
    const water = [add('Tomatoes need water every day'), add('Tomatoes need water twice a week')];
    reflect('close_call', water, { type: 'contradiction', a: water[0], b: water[1], reason: 'Both say how often to water the same plant.' });

    page = await openWindow({ dist, call, theme, reducedMotion: true });
    const panel = `document.querySelector('aside.detail').innerText`;
    const says = (words: string) => page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
    const press = (label: string, within = 'aside.detail') => page.eval(`[...document.querySelectorAll('${within} button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
    await says('7 memories');
    await says('These two disagree');
    expect(await page.eval(panel)).toContain('A reminder is only right if the frost date is.');
    expect(await page.eval(`document.querySelector('.count').textContent`)).toBe('1');
    expect(await page.eval(`(() => { const d = document.querySelector('aside.detail'); return d.scrollWidth - d.clientWidth; })()`)).toBeLessThanOrEqual(0);
    await shot(`catchup-${theme}`);

    await press('New lesson: “Clear the cache before a release build”');
    await page.until(`${panel}.includes('Both builds failed on stale files')`);
    expect(await page.eval(`document.querySelector('.badges').innerText`)).toContain('From reflection');
    await shot(`detail-${theme}`);
    await press('Back');
    await page.until(`${HEADING} === 'Catch up'`);

    await page.eval(`[...document.querySelectorAll('aside.detail .catch-session li')].find((li) => li.innerText.includes('Clear the cache')).querySelector('.actions button').click()`);
    await says('6 memories'); // the lesson's dot has left the brain
    await page.until(`!${panel}.includes('Clear the cache')`);
    await press('Keep “Tomatoes need water twice a week”');
    await says('5 memories');
    await page.until(`!${panel}.includes('These two disagree')`);
    expect(await page.eval(`document.querySelector('.count').hidden`)).toBe(true);
    expect(ctx.db.prepare('SELECT status FROM memories WHERE id = ?').get(water[0])).toMatchObject({ status: 'superseded' });

    await press('Settings', 'nav');
    await says('0 of 10 today');
    await page.eval(`document.querySelector('#refl-title').scrollIntoView()`);
    await shot(`settings-${theme}`);
  }, 30_000);

  test.each([['dark', 1280], ['light', 400]] as const)('a repaired vault says what was kept, and which memories to look at (%s, %i px)', async (theme, width) => {
    const own = vaultCtx('demo-assistant');
    for (let i = 0; i < 300; i += 1) writeMemory(own.ctx, { kind: 'knowledge', title: `Garden note ${i}`, body: `Water the bed ${i}. `.repeat(40), origin: 'user', trust: 'trusted' });
    const { file } = await takeCheckedBackup(own.ctx, new Date('2026-12-22T12:00:00.000Z'));
    const path = own.vault.path;
    const pages = own.ctx.db.prepare("SELECT pageno FROM dbstat WHERE name = 'memories' AND pagetype = 'leaf' LIMIT 3 OFFSET 10").all() as Array<{ pageno: number }>;
    own.vault.close();
    const fd = openSync(path, 'r+');
    for (const p of [1, ...pages.map((x) => x.pageno)]) writeSync(fd, Buffer.alloc(4096), 0, 4096, (p - 1) * 4096);
    closeSync(fd);
    small = { vault, ctx };
    vault = await openOrRepair(path, 'demo-assistant', { now: new Date(), notice: async () => {} });
    ctx = { ...own.ctx, db: vault.db, vault };

    page = await openWindow({ dist, call, theme, reducedMotion: true, width });
    const press = (label: string) => page.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
    await page.until(`document.querySelector('.count')?.textContent === '1'`);
    const note = `document.querySelector('.health-note').textContent`;
    expect(await page.eval(note)).toMatch(/Repaired today at \d\d:\d\d300 memories kept\. Nothing was lost\.\d+ came from the backup of .*22/);
    await press('Show the damaged file');
    expect(await page.eval(note)).toContain('damaged');
    expect(await page.eval(`(() => { const d = document.querySelector('aside.detail'); return d.scrollWidth - d.clientWidth; })()`)).toBeLessThanOrEqual(0);
    await page.until(`document.querySelector('.health-note').getBoundingClientRect().right <= innerWidth`);
    await shot(`repair-${theme}-${width}`);
    await press('Show them');
    await page.until(`document.querySelector('aside.detail').innerText.includes('Garden note')`);
    await press('Back');
    await press('Dismiss');
    await page.until(`!document.querySelector('.health-note')`);
    await page.until(`document.querySelector('.count').hidden`);
    if (width < 900) // the panel lies over the views
      await page.eval(`document.querySelector('.catch-button').click()`);
    await press('Settings');
    await page.until(`document.body.innerText.includes(${JSON.stringify(file)})`);
    await page.eval(`document.querySelector('#health-title').scrollIntoView()`);
    expect(await page.eval(`document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth`)).toBeLessThanOrEqual(0);
    await shot(`health-${theme}-${width}`);
  }, 30_000);

  /** Fly to a memory through the search, zoom in to 40x at its dot, click the dot, and read what opened. */
  async function clickAt40(id: string, n: number): Promise<string> {
    await search(`"Big memory ${n}"`);
    await page.until(`${HEADING}?.endsWith('found') && [...document.querySelectorAll('.catch-item')].some((b) => b.textContent === 'Big memory ${n}')`);
    await page.eval(`[...document.querySelectorAll('.catch-item')].find((b) => b.textContent === 'Big memory ${n}').click()`);
    await page.until(`document.querySelector('aside.detail').innerText.includes('Body number ${n}.')`);
    await search('');
    await page.eval(`document.querySelector('.back').click()`);
    await page.until(`${HEADING} === 'Catch up'`);
    await new Promise((r) => setTimeout(r, 300)); // the cleared search settles
    let p = await spot(id, KINDS[n % KINDS.length]);
    const zoom = Number(await page.eval(`document.querySelector('.brain-canvas').dataset.camera.split(',')[4]`));
    await page.wheel(p.x, p.y, -Math.log(40 / zoom) / 0.0022);
    await page.until(`Math.abs(Number(document.querySelector('.brain-canvas').dataset.camera?.split(',')[4]) - 40) < 0.5`);
    p = await spot(id, KINDS[n % KINDS.length]);
    // Nothing may lie over a dot that is close enough to pick: names, which arrive a little later, keep clear of it.
    await page.until(`document.querySelector('.brain-label') !== null`);
    await new Promise((r) => setTimeout(r, 300));
    expect(await page.eval(`(e => e.classList.contains('brain-canvas') ? 'the brain' : e.outerHTML.slice(0, 200))(document.elementFromPoint(${p.x}, ${p.y}))`)).toBe('the brain');
    await page.click(p.x, p.y);
    await page.until(`document.querySelector('aside.detail').innerText.includes('Body number') || ${HEADING}?.endsWith('memories here')`);
    const opened = await page.eval<string>(`document.querySelector('aside.detail').innerText`);
    await page.eval(`document.querySelector('.back').click()`);
    await page.key('Home');
    await page.eval(`document.querySelector('.brain-canvas').focus()`);
    await page.key('Home');
    return opened;
  }

  test('50,000 memories show first dots within 1 s and all within 4 s, and dots open what they are', async () => {
    const { ids, first, all, gpu } = await openBig(50_000);
    if (!/swiftshader|software|basic render/i.test(gpu)) { expect(first).toBeLessThan(1000); expect(all).toBeLessThan(4000); }
    let alone = 0;
    for (let k = 0; k < 20; k += 1) {
      const n = k * 2467 + 11;
      const opened = await clickAt40(ids[n], n);
      // Two dots can line up exactly from one side: then a short list names both.
      if (opened.includes(`Body number ${n}.`)) alone += 1; else expect(opened).toContain(`Big memory ${n}`);
    }
    expect(alone).toBeGreaterThanOrEqual(18);
  }, 90_000);

  test('100,000 memories still load completely and stay usable', async () => {
    const { ids } = await openBig(100_000);
    expect(await clickAt40(ids[77_777], 77_777)).toContain('77777');
  }, 90_000);
});
