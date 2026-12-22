import { test, expect, describe, beforeAll, afterAll, afterEach } from 'vitest';
import { resolve } from 'node:path';
import { build } from 'vite';
import { PROTOCOL_VERSION } from '@engram/protocol';
import { freshDir } from '../../../service/test/helpers.js';
import { vaultCtx } from '../../../service/test/memHarness.js';
import { registerHandlers } from '../../../service/src/handlers.js';
import { createCoreHandlers } from '../../../service/src/rpc/core.js';
import { createDispatcher, type Ctx } from '../../../service/src/rpc/dispatch.js';
import { writeMemory } from '../../../service/src/memory/memories.js';
import { recall } from '../../../service/src/recall/recall.js';
import { project, type Camera } from '../../src/brain/camera.js';
import { position } from '../../src/brain/layout.js';
import type { OpenVault } from '../../../service/src/store/db.js';
import { findBrowser, openWindow, type Page } from './driver.js';

const HEADING = `document.querySelector('aside.detail h2')?.textContent`;
const UI = resolve(import.meta.dirname, '..', '..');
const browser = findBrowser();
if (!browser) console.warn('No Edge or Chrome found (set ENGRAM_BROWSER): the real-window tests are skipped.');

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
    await page.eval('breakIt()');
    await page.until('lost.length === 1 && lost[0] === false');
    expect(await page.eval('frame()')).toBeGreaterThan(200);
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
});
