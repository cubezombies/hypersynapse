import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');
let dir: string;
beforeEach(() => { dir = join(ROOT, 'tmp', `program-${process.pid}-${Date.now()}-p`); mkdirSync(join(dir, 'shop', '.git'), { recursive: true }); });
afterEach(async () => {
  for (let left = 300; ; left -= 1) { // the hub ends on its own, two seconds after its last window
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
});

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
});
