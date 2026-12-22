import { test, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { freshDir } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const MAIN = join(ROOT, 'packages', 'service', 'src', 'main.ts');

function run(args: string[], stdinLines: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => done({ code, stdout, stderr }));
    for (const line of stdinLines) child.stdin.write(line + '\n');
  });
}

test('main.ts end-to-end: hello then shutdown', async () => {
  const vault = join(freshDir('main'), 'vault.db');
  const r = await run(['--vault', vault, '--app', 'test'], [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hello', params: { clientProtocol: '1.0.0' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: {} })
  ]);
  expect(r.code).toBe(0);
  const responses = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(responses.find((x) => x.id === 1).result).toMatchObject({ protocolVersion: '1.1.0', appId: 'test' });
  expect(responses.find((x) => x.id === 2).result).toEqual({ ok: true });
  // stderr carries only the service's own log lines.
  for (const line of r.stderr.trim().split('\n').filter(Boolean)) expect(line).toMatch(/^\[engram\] /);
}, 30000);

test('missing arguments → usage on stderr, exit 2', async () => {
  const r = await run([], []);
  expect(r.code).toBe(2);
  expect(r.stderr).toContain('usage:');
}, 30000);

test('a vault that cannot be opened → one fatal JSON line, exit 1', async () => {
  const vault = join(freshDir('fatal'), 'vault.db');
  const first = await run(['--vault', vault, '--app', 'vy'], [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'shutdown', params: {} })]);
  expect(first.code).toBe(0);
  const r = await run(['--vault', vault, '--app', 'kindred'], []);
  expect(r.code).toBe(1);
  expect(JSON.parse(r.stdout.trim())).toMatchObject({ fatal: { code: 1004 } });
}, 30000);

// Review 2026-12-22, item 14: a fatal open is reported cleanly, without an uncaught stack trace.
test('a fatal open leaves no stack trace on stderr', async () => {
  const vault = join(freshDir('fatal'), 'vault.db');
  await run(['--vault', vault, '--app', 'vy'], [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'shutdown', params: {} })]);
  const r = await run(['--vault', vault, '--app', 'kindred'], []);
  expect(r.code).toBe(1);
  for (const line of r.stderr.trim().split('\n').filter(Boolean)) expect(line).toMatch(/^\[engram\] /);
}, 30000);
