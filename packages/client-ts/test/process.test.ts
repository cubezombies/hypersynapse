import { test, expect, afterEach } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { VaultProcess } from '../src/process.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-service.mjs');
const procs: VaultProcess[] = [];
afterEach(async () => { while (procs.length) await procs.pop()!.close().catch(() => {}); });

function make(runs: string[], extra: Record<string, unknown> = {}): VaultProcess {
  const dir = join(ROOT, 'tmp', `proc-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  const plan = join(dir, 'plan.json');
  writeFileSync(plan, JSON.stringify({ runs }));
  const p = new VaultProcess({ command: process.execPath, args: [FAKE], vaultPath: plan, appId: 'test', ...extra });
  procs.push(p);
  return p;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
};

// Review 2026-12-22, item 8.
test('a child that never answers hello is killed when start fails', async () => {
  const p = make(['silent'], { requestTimeoutMs: 300 });
  const started = p.start();
  const pid = p.pid()!;
  await expect(started).rejects.toMatchObject({ data: { reason: 'timeout' } });
  expect(await until(() => !alive(pid))).toBe(true);
});

// Review 2026-12-22, item 7.
test('a call made while a restarted child crashes in startup waits for the next restart', async () => {
  const p = make(['ok', 'crash', 'ok']);
  await p.start();
  await p.call('boom', {}).catch(() => {});
  // Run 2 crashes during startup; the supervisor restarts again, and this call is answered by run 3.
  expect(await p.call('ping', {})).toEqual({ run: 2 });
});
