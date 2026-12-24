import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { extname, join } from 'node:path';

const ORIGIN = 'https://hypersynapse.invalid';
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const STARTS_MS = 20_000;

/** An installed browser that can show a page as a window of its own: Edge, Chrome, Brave or Chromium. */
export function findBrowser(env: Record<string, string | undefined> = process.env, there: (path: string) => boolean = existsSync): string | null {
  if (env.HYPERSYNAPSE_BROWSER) return there(env.HYPERSYNAPSE_BROWSER) ? env.HYPERSYNAPSE_BROWSER : null;
  const windows = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter((x): x is string => !!x)
    .flatMap((p) => ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe', 'Chromium/Application/chrome.exe'].map((x) => join(p, x)));
  const mac = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  const linux = (env.PATH ?? '').split(':').flatMap((p) => names.map((n) => join(p, n)));
  return (process.platform === 'win32' ? windows : process.platform === 'darwin' ? mac : linux).find(there) ?? null;
}

export interface WindowOptions {
  browser: string;
  /** The page's files by path, `index.html` first of all. */
  files: Map<string, Buffer>;
  /** A folder for the browser's own notes, so that it is a program of its own and not a tab among the user's. */
  profile: string;
  /** What the page may call, by its name on `window`. */
  calls: Record<string, (method: string, params: unknown) => Promise<unknown>>;
  flags?: string[];
  onLog?: (line: string) => void;
}

export interface OpenWindow {
  /** Settles when the user has closed it. */
  closed: Promise<void>;
  close(): Promise<void>;
  /** Brings the window before the others. */
  toFront(): Promise<void>;
  /** Runs a script in the page. */
  run(js: string): Promise<any>;
}

/** In the page: each bridge is a function that passes a call on and waits for the answer. */
const bridge = (names: string[]) => `(() => {
  if (location.origin !== ${JSON.stringify(ORIGIN)}) return;
  let n = 0; const waiting = new Map(); const pass = window.__pass; delete window.__pass;
  for (const name of ${JSON.stringify(names)}) window[name] = (method, params) => new Promise((ok, no) => { waiting.set(++n, { ok, no }); pass(JSON.stringify({ n, name, method, params })); });
  Object.defineProperty(window, '__answer', { value: (n, r) => { const w = waiting.get(n); waiting.delete(n); if (!w) return; if (r.error) w.no(Object.assign(new Error(r.error.message), r.error)); else w.ok(r.ok); } });
})()`;

/**
 * Shows the page in a window of an installed browser. Browser and program talk through a pipe between the two, so nothing
 * listens on a network port, and whatever the page asks for is answered here or refused: it reaches no network.
 */
export async function openWindow(opts: WindowOptions): Promise<OpenWindow> {
  mkdirSync(opts.profile, { recursive: true, mode: 0o700 });
  const child = spawn(opts.browser, [
    `--app=${ORIGIN}/`, '--remote-debugging-pipe', `--user-data-dir=${opts.profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=1280,860', ...(opts.flags ?? [])
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const [to, from] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  const waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
  let id = 0;
  let page = '';
  let over!: () => void;
  const closed = new Promise<void>((r) => { over = r; });
  const end = () => { for (const w of waiting.values()) w.fail(new Error('the window is closed')); waiting.clear(); over(); };
  child.on('error', end);
  child.on('exit', end);
  to.on('error', () => {});
  from.on('error', () => {});

  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((done, fail) => {
    waiting.set(id += 1, { done, fail });
    to.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  const run = async (js: string) => {
    const r = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true }, page);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  async function call(payload: string): Promise<void> {
    const { n, name, method, params } = JSON.parse(payload);
    let reply: object;
    try {
      reply = { ok: (await opts.calls[name](method, params)) ?? null };
    } catch (error) {
      const e = error as Error & { code?: number; data?: unknown };
      reply = { error: { message: e.message, code: e.code, data: e.data } };
    }
    await send('Runtime.evaluate', { expression: `window.__answer(${Number(n)}, JSON.parse(${JSON.stringify(JSON.stringify(reply))}))` }, page);
  }
  async function serve({ requestId, request }: any): Promise<void> {
    const url = new URL(request.url);
    const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = url.origin === ORIGIN ? opts.files.get(path) : undefined;
    if (!file) return void await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, page);
    await send('Fetch.fulfillRequest', { requestId, responseCode: 200, body: file.toString('base64'), responseHeaders: [
      { name: 'Content-Type', value: TYPES[extname(path)] ?? 'application/octet-stream' }, { name: 'Cache-Control', value: 'no-store' }] }, page);
  }

  let rest = Buffer.alloc(0);
  from.on('data', (part: Buffer) => {
    rest = Buffer.concat([rest, part]);
    for (let nul; (nul = rest.indexOf(0)) >= 0; rest = rest.subarray(nul + 1)) {
      const m = JSON.parse(rest.subarray(0, nul).toString('utf8'));
      if (m.id) {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) w?.fail(new Error(m.error.message)); else w?.done(m.result);
      } else if (m.method === 'Fetch.requestPaused') void serve(m.params).catch(() => {});
      else if (m.method === 'Runtime.bindingCalled') void call(m.params.payload).catch((e) => opts.onLog?.(`[window] ${(e as Error).message}`));
      // The browser may live on without a window, as Edge does.
      else if (m.method === 'Target.targetDestroyed' && m.params.targetId === target) void close();
    }
  });

  let target = '';
  const close = async () => {
    void send('Browser.close').catch(() => {});
    const late = setTimeout(() => child.kill(), 3000);
    await closed;
    clearTimeout(late);
  };

  const failed = new Promise<never>((_, no) => { setTimeout(() => no(new Error('the browser did not open a window')), STARTS_MS).unref(); void closed.then(() => no(new Error('the browser did not open a window'))); });
  try {
    await Promise.race([failed, (async () => {
      await send('Target.setDiscoverTargets', { discover: true });
      while (!target) {
        const { targetInfos } = await send('Target.getTargets');
        target = targetInfos.find((t: any) => t.type === 'page')?.targetId ?? '';
        if (!target) await new Promise((r) => setTimeout(r, 50));
      }
      page = (await send('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
      await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page);
      await send('Page.enable', {}, page);
      await send('Runtime.enable', {}, page);
      await send('Runtime.addBinding', { name: '__pass' }, page);
      await send('Page.addScriptToEvaluateOnNewDocument', { source: bridge(Object.keys(opts.calls)) }, page);
      await send('Page.navigate', { url: `${ORIGIN}/` }, page);
    })()]);
  } catch { child.kill(); throw new Error('the browser did not open a window'); }
  return { closed, close, run, toFront: async () => { await send('Page.bringToFront', {}, page); } };
}
