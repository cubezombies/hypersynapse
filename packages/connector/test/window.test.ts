import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { findBrowser, openWindow, type OpenWindow } from '../src/window.js';

const browser = findBrowser();
const profile = join(resolve(import.meta.dirname, '..', '..', '..'), 'tmp', `window-${process.pid}-${Date.now()}`);
let open: OpenWindow | undefined;
afterEach(async () => { await open?.close(); open = undefined; rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

const PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self' http: https:"><title>T</title><script type="module" src="./a/x.js"></script>`;
const files = (js: string) => new Map([['index.html', Buffer.from(PAGE)], ['a/x.js', Buffer.from(js)]]);
const start = async (js: string, calls = {}) => { open = await openWindow({ browser: browser!, files: files(js), profile, calls, flags: ['--headless=new'] }); return open; };
const until = async (w: OpenWindow, js: string) => { await expect.poll(() => w.run(js).catch(() => undefined), { timeout: 10_000 }).toBeTruthy(); return w.run(js); };

test.skipIf(!browser)('the page is shown and calls come back, errors with their code', async () => {
  const w = await start(`
    window.got = await window.vaultCall('add', { a: 'ü "q" </script>' });
    window.bad = await window.vaultCall('no').catch((e) => [e.message, e.code]);`, {
    vaultCall: async (method: string, params: any) => { if (method === 'no') throw Object.assign(new Error('not so'), { code: 7 }); return { method, a: params.a }; }
  });
  await until(w, 'window.bad');
  expect(await w.run('[got, bad, typeof window.__pass]')).toEqual([{ method: 'add', a: 'ü "q" </script>' }, ['not so', 7], 'undefined']);
});

test.skipIf(!browser)('the page reaches no network, and nothing listens on a port', async () => {
  const w = await start(`window.out = await Promise.all(['https://example.com/', 'http://127.0.0.1:1/', '/not-there'].map((u) => fetch(u).then(() => 'reached', () => 'refused')));`);
  expect(await until(w, 'window.out')).toEqual(['refused', 'refused', 'refused']);
  if (process.platform === 'win32') {
    const listening = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$ids = (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${profile.split(/[\\/]/).at(-1)}*' }).ProcessId; @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess }).Count`], { encoding: 'utf8' });
    expect(listening.trim()).toBe('0');
  }
}, 30_000);

test.skipIf(!browser)('it says when the user has closed the window', async () => {
  const w = await start('window.ready = 1');
  await until(w, 'window.ready');
  void w.run('window.close()').catch(() => {});
  await w.closed;
  open = undefined;
});

test('a browser that does not start is an error', async () => {
  await expect(openWindow({ browser: join(profile, 'no-such-browser'), files: files(''), profile, calls: {} })).rejects.toThrow('did not open a window');
});
