import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { freshDir } from '../../../service/test/helpers.js';

const USUAL = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
];
/** The browser to test in: HYPERSYNAPSE_BROWSER, or an installed Edge or Chrome. */
export function findBrowser(): string | null {
  const own = process.env.HYPERSYNAPSE_BROWSER;
  if (own) return existsSync(own) ? own : null;
  return USUAL.find((p) => existsSync(p)) ?? null;
}

/** Hosts that send the policy as a header get this one line of it; in a <meta> tag browsers say they skip it. */
const KNOWN = "'frame-ancestors' is ignored";
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Page {
  eval<T = any>(js: string): Promise<T>;
  /** Ask again until the expression is truthy, and return it. */
  until<T = any>(js: string, ms?: number): Promise<T>;
  mouse(type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number, opts?: Record<string, unknown>): Promise<void>;
  click(x: number, y: number): Promise<void>;
  wheel(x: number, y: number, dy: number): Promise<void>;
  key(key: string): Promise<void>;
  media(f: { theme?: 'dark' | 'light'; reducedMotion?: boolean }): Promise<void>;
  size(w: number, h: number): Promise<void>;
  screenshot(file?: string): Promise<Buffer>;
  /** Exceptions, console errors and blocked requests, as text. */
  errors: string[];
  close(): Promise<void>;
}

/**
 * Open a built page in a headless browser exactly as a host would: served unchanged, content security policy included.
 * `window.vaultCall` goes over the debugging channel, so the page needs no permission of its own.
 */
export async function openWindow(opts: {
  dist: string; path?: string; call(method: string, params: unknown): Promise<unknown>; flags?: string[]; before?: string;
  theme?: 'dark' | 'light'; reducedMotion?: boolean; width?: number; height?: number;
}): Promise<Page> {
  const root = resolve(opts.dist);
  const server = createServer((req, res) => {
    const file = resolve(join(root, decodeURIComponent(new URL(req.url!, 'http://x').pathname)));
    if (!file.startsWith(root + sep) || !existsSync(file)) { res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const profile = freshDir('browser');
  const child = spawn(findBrowser()!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', '--enable-unsafe-swiftshader', ...(opts.flags ?? []), 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const portFile = join(profile, 'DevToolsActivePort');
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 100 && !target; i += 1) {
    await wait(100);
    if (!existsSync(portFile)) continue;
    try {
      const port = readFileSync(portFile, 'utf8').split('\n')[0];
      target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((t) => t.type === 'page');
    } catch { /* not listening yet */ }
  }
  if (!target) { child.kill(); server.close(); throw new Error('the browser did not start'); }

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { socket.onopen = r; });
  let id = 0;
  const waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
  const errors: string[] = [];
  const send = (method: string, params: object = {}) => new Promise<any>((done, fail) => {
    id += 1;
    waiting.set(id, { done, fail });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(js: string): Promise<any> {
    const r = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  async function answer(payload: string): Promise<void> {
    const { n, method, params } = JSON.parse(payload);
    let reply: string;
    try { reply = `ok: ${JSON.stringify((await opts.call(method, params)) ?? null)}`; } catch (e: any) { reply = `error: ${JSON.stringify(String(e?.message ?? e))}`; }
    if (socket.readyState === WebSocket.OPEN) await send('Runtime.evaluate', { expression: `window.__answer(${n}, { ${reply} })` });
  }
  socket.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.fail(new Error(m.error.message)); else w?.done(m.result);
    } else if (m.method === 'Runtime.bindingCalled') void answer(m.params.payload).catch(() => {});
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a: any) => a.value ?? a.description).join(' '));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !m.params.entry.text.includes(KNOWN)) errors.push(m.params.entry.text);
  };
  socket.onclose = () => { for (const w of waiting.values()) w.fail(new Error('the browser closed')); waiting.clear(); };

  const media = async (f: { theme?: string; reducedMotion?: boolean }) => {
    await send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: f.theme ?? 'dark' }, { name: 'prefers-reduced-motion', value: f.reducedMotion ? 'reduce' : 'no-preference' }] });
  };
  const size = async (w: number, h: number) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); };
  await Promise.all([send('Runtime.enable'), send('Page.enable'), send('Log.enable')]);
  await media(opts);
  await size(opts.width ?? 1440, opts.height ?? 860);
  await send('Runtime.addBinding', { name: '__call' });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    let n = 0; const waiting = new Map();
    window.vaultCall = (method, params) => new Promise((ok, no) => { waiting.set(++n, { ok, no }); window.__call(JSON.stringify({ n, method, params })); });
    window.__answer = (n, r) => { const w = waiting.get(n); waiting.delete(n); if ('error' in r) w.no(new Error(r.error)); else w.ok(r.ok); };
  })(); ${opts.before ?? ''}` });
  await send('Page.navigate', { url: `${origin}/${opts.path ?? 'index.html'}` });

  const mouse: Page['mouse'] = async (type, x, y, o = {}) => { await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...o }); };
  return {
    eval: evaluate,
    async until(js, ms = 10_000) {
      const end = Date.now() + ms;
      let last: unknown;
      for (;;) {
        try { const v = await evaluate(js); if (v) return v; last = v; } catch (e) { if (String(e).includes('SyntaxError')) throw e; last = e; }
        if (Date.now() > end) throw new Error(`timed out waiting for ${js} (last: ${String(last)}; page errors: ${errors.join(' | ') || 'none'})`);
        await wait(50);
      }
    },
    mouse,
    async click(x, y) { await mouse('mouseMoved', x, y, { button: 'none' }); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); },
    async wheel(x, y, dy) { await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); },
    async key(key) {
      const code: Record<string, number> = { Tab: 9, Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36 };
      const p = { key, windowsVirtualKeyCode: code[key] ?? key.toUpperCase().charCodeAt(0), text: key === 'Enter' ? '\r' : key.length === 1 ? key : undefined };
      await send('Input.dispatchKeyEvent', { type: p.text ? 'keyDown' : 'rawKeyDown', ...p });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
    },
    media,
    size,
    async screenshot(file) {
      const shot = Buffer.from((await send('Page.captureScreenshot', file?.endsWith('.jpg') ? { format: 'jpeg', quality: 85 } : { format: 'png' })).data, 'base64');
      if (file) writeFileSync(file, shot);
      return shot;
    },
    errors,
    async close() {
      const gone = new Promise((r) => { child.once('exit', r); });
      await Promise.race([send('Browser.close').catch(() => {}), wait(2000)]);
      socket.close();
      await Promise.race([gone, wait(3000)]);
      if (child.exitCode === null) child.kill();
      server.close();
      server.closeAllConnections();
    }
  };
}
