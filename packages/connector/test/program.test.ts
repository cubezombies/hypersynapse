import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { addressOf } from '../src/home.js';
import { findBrowser } from '../src/window.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');
let dir: string;
beforeEach(() => { dir = join(ROOT, 'tmp', `program-${process.pid}-${Date.now()}-p`); mkdirSync(join(dir, 'shop', '.git'), { recursive: true }); });
afterEach(async () => {
  const mine = dir;
  for (let left = 800; ; left -= 1) { // the hub ends on its own, two seconds after its last window
    try { rmSync(mine, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
}, 45_000);

describe.each([
  ['from source', process.execPath, ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'program.ts')], true],
  ['as it ships', EXE, [], existsSync(EXE)]
] as const)('%s', (_name, command, args, there) => {
  const window = () => {
    const child = spawn(command, [...args, 'connect'], { cwd: join(dir, 'shop'), env: { ...process.env, HYPERSYNAPSE_HOME: join(dir, 'home'), HYPERSYNAPSE_HUB_IDLE_MS: '2000', CLAUDE_PROJECT_DIR: '' }, windowsHide: true });
    let buffer = '';
    const waiting = new Map<number, (m: any) => void>();
    child.stdout.setEncoding('utf8').on('data', (d) => {
      buffer += d;
      for (let nl; (nl = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(nl + 1)) { const m = JSON.parse(buffer.slice(0, nl)); waiting.get(m.id)?.(m); }
    });
    let id = 0;
    const call = (name: string, params: object) => new Promise<any>((r) => { id += 1; waiting.set(id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: params } })}\n`); });
    return { call, kill: () => child.kill('SIGKILL'), end: () => new Promise<number | null>((r) => { child.once('exit', r); child.stdin.end(); }) };
  };

  test.skipIf(!there)('two windows share a project, also after the one that started the hub is killed', async () => {
    const [a, b] = [window(), window()];
    expect((await a.call('remember', { title: 'Port', text: 'The shop listens on 8123' })).result.content[0].text).toContain('Remembered for shop');
    expect((await b.call('recall', { query: 'shop port' })).result.content[0].text).toContain('8123');
    a.kill();
    expect((await b.call('recall', { query: 'shop port' })).result.content[0].text).toContain('8123');
    expect(await b.end()).toBe(0);
  }, 60_000);

  test.skipIf(!there)('a hub that hangs keeps no tool waiting', async () => {
    mkdirSync(join(dir, 'home'));
    const mute = createServer((s) => { s.on('error', () => {}); }).listen(addressOf(join(dir, 'home')));
    try {
      const from = Date.now();
      const child = spawn(command, [...args, 'hook', 'claude-code', '--home', join(dir, 'home')], { windowsHide: true });
      child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: join(dir, 'shop'), prompt: 'Fix the port' }));
      let said = '';
      child.stdout.on('data', (d) => { said += d; });
      expect(await new Promise((r) => child.once('exit', r))).toBe(0);
      expect(said).toBe('');
      expect(Date.now() - from).toBeLessThan(5000); // two seconds of it are the wait
    } finally { mute.close(); }
  }, 20_000);

  test.skipIf(!there || !findBrowser())('the window opens once, and closes with its program', async () => {
    const start = () => spawn(command, [...args, 'window', '--home', join(dir, 'home'), '--project', join(dir, 'shop')], { env: { ...process.env, HYPERSYNAPSE_HUB_IDLE_MS: '2000', HYPERSYNAPSE_BROWSER_FLAGS: '--headless=new' }, windowsHide: true });
    const ends = (c: ReturnType<typeof start>) => new Promise<number | null>((r) => c.once('exit', r));
    const first = start();
    let over = false;
    void ends(first).then(() => { over = true; });
    await expect.poll(() => existsSync(join(dir, 'home', 'window', 'browser', 'Default')), { timeout: 20_000 }).toBe(true);
    expect(await ends(start())).toBe(0);
    expect(over).toBe(false);
    first.kill('SIGKILL'); // the folder can be deleted afterwards only when the browser is gone, too
  }, 60_000);
});
