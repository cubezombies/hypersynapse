import { PROTOCOL_VERSION } from '@hypersynapse/protocol';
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
  expect(responses.find((x) => x.id === 1).result).toMatchObject({ protocolVersion: PROTOCOL_VERSION, appId: 'test' });
  expect(responses.find((x) => x.id === 2).result).toEqual({ ok: true });
  // stderr carries only the service's own log lines.
  for (const line of r.stderr.trim().split('\n').filter(Boolean)) expect(line).toMatch(/^\[hypersynapse\] /);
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
  for (const line of r.stderr.trim().split('\n').filter(Boolean)) expect(line).toMatch(/^\[hypersynapse\] /);
}, 30000);

// Vault hygiene, Task 7: the service runs housekeeping by itself after the handshake.
test('the service runs housekeeping after hello', async () => {
  const { openVault } = await import('../src/store/db.js');
  const vault = join(freshDir('hk'), 'vault.db');
  const v = openVault(vault, 'vy');
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  v.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES('01OLDEPISODE', 'episode', 'old', 'old episode', '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?)`).run(old, old, old);
  v.close();
  const lines = [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hello', params: { clientProtocol: '1.1.0' } })];
  for (let i = 0; i < 20; i += 1) lines.push(JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'housekeeping.status', params: {} }));
  lines.push(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'memory.get', params: { id: '01OLDEPISODE' } }));
  lines.push(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'shutdown', params: {} }));
  const r = await runPaced(['--vault', vault, '--app', 'vy'], lines, 100);
  const responses = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(responses.some((x) => x.id >= 100 && x.result?.lastRun?.archived === 1)).toBe(true);
  expect(responses.find((x) => x.id === 2).result.status).toBe('archived');
}, 60000);

test('host defaults sent right after hello apply before the first sweep', async () => {
  const { openVault } = await import('../src/store/db.js');
  const vault = join(freshDir('hkdef'), 'vault.db');
  const v = openVault(vault, 'vy');
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  v.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES('01OLDEPISODE', 'episode', 'old', 'old episode', '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?)`).run(old, old, old);
  v.close();
  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'hello', params: { clientProtocol: '1.1.0' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'settings.defaults', params: { values: { 'retention.enabled': false } } })
  ];
  for (let i = 0; i < 10; i += 1) lines.push(JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'housekeeping.status', params: {} }));
  lines.push(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'memory.get', params: { id: '01OLDEPISODE' } }));
  lines.push(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'shutdown', params: {} }));
  const r = await runAfterFirstReply(['--vault', vault, '--app', 'vy'], lines, 100);
  const responses = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  expect(responses.some((x) => x.id >= 100 && x.result?.lastRun)).toBe(true);
  expect(responses.find((x) => x.id === 3).result.status).toBe('active');
}, 60000);

function runPaced(args: string[], lines: string[], gapMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => done({ code, stdout, stderr }));
    lines.forEach((line, i) => setTimeout(() => child.stdin.write(line + '\n'), i * gapMs));
  });
}

/** Like a real client: send the first line, wait for its answer, then send the rest paced. */
function runAfterFirstReply(args: string[], lines: string[], gapMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let sent = false;
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!sent && stdout.includes('\n')) {
        sent = true;
        child.stdin.write(lines[1] + '\n');
        lines.slice(2).forEach((line, i) => setTimeout(() => child.stdin.write(line + '\n'), (i + 1) * gapMs));
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => done({ code, stdout, stderr }));
    child.stdin.write(lines[0] + '\n');
  });
}
