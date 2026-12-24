import { test, expect, afterEach } from 'vitest';
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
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

test('a call waits through a repair longer than its timeout, and onRepair hears of it', async () => {
  const heard: string[] = [];
  const p = make(['ok'], { requestTimeoutMs: 2500, onRepair: (s: string) => { heard.push(s); throw new Error('the app has a bug'); } });
  await p.start();
  const [repaired, other] = await Promise.all([p.call('repair', { ms: 4000 }), until(() => heard.length === 1).then(() => p.call('ping', {}))]);
  expect([repaired, other, heard]).toEqual([{ run: 0 }, { run: 0 }, ['started', 'finished']]);
  // The clocks run again afterwards.
  await expect(p.call('repair', { ms: 1, mute: true })).rejects.toMatchObject({ data: { reason: 'timeout' } });
});

test('the first hello waits through a repair too', async () => {
  const heard: string[] = [];
  const p = make(['repairs'], { requestTimeoutMs: 1000, onRepair: (s: string) => heard.push(s) });
  await p.start();
  expect([await p.call('ping', {}), heard]).toEqual([{ run: 0 }, ['started', 'finished']]);
});

test('a service that ends during a repair fails its calls at once, and the repair is over for the app', async () => {
  const heard: string[] = [];
  const p = make(['ok'], { onRepair: (s: string) => heard.push(s) });
  await p.start();
  await expect(p.call('repair', { ms: 100, die: true })).rejects.toMatchObject({ data: { reason: 'service exited' } });
  expect(heard).toEqual(['started', 'finished']);
  expect(await p.call('ping', {})).toEqual({ run: 1 });
});

test('closing or a crash during a repair: the next start has every memory', async () => {
  const dir = join(ROOT, 'tmp', `proc-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  const vaultPath = join(dir, 'vault.db');
  const real = (extra: Record<string, unknown> = {}) => {
    const p = new VaultProcess({ command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')], vaultPath, appId: 'test', ...extra });
    procs.push(p);
    return p;
  };
  let p = real();
  await p.start();
  await Promise.all(Array.from({ length: 300 }, (_, i) => p.call('memory.write', { kind: 'knowledge', title: `note ${i}`, body: 'b '.repeat(400), origin: 'user', trust: 'trusted' })));
  await p.close();
  for (const stop of ['close', 'kill'] as const) {
    const file = openSync(vaultPath, 'r+');
    writeSync(file, Buffer.alloc(4096), 0, 4096, 0);
    closeSync(file);
    p = real({ onRepair: (s: string) => { if (s === 'started') void (stop === 'close' ? p.close() : process.kill(p.pid()!, 'SIGKILL')); } });
    await p.start().catch(() => {});
    await p.close();
    p = real();
    await p.start();
    const { items } = (await p.call('memory.list', { limit: 500 })) as { items: Array<{ title: string }> };
    expect([stop, new Set(items.map((m) => m.title)).size]).toEqual([stop, 300]);
    await p.close();
  }
}, 60_000);
