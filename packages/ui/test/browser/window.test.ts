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
import type { OpenVault } from '../../../service/src/store/db.js';
import { findBrowser, openWindow, type Page } from './driver.js';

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

  test('the built window opens under its own CSP with no errors', async () => {
    page = await openWindow({ dist, call });
    await page.until(`document.body.innerText.includes('demo-assistant')`);
    expect((await call('hello', { clientProtocol: PROTOCOL_VERSION }) as any).protocolVersion).toBe(PROTOCOL_VERSION);
  }, 30_000);
});
