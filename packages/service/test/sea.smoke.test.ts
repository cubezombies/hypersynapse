import { test, expect } from 'vitest';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createVault } from '../../client-ts/src/index.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', process.platform === 'win32' ? 'memory-vault-service.exe' : 'memory-vault-service');

test.skipIf(!existsSync(EXE))('the standalone executable serves the protocol', async () => {
  const dir = join(ROOT, 'tmp', `sea-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const logs: string[] = [];
  const v = await createVault({ command: EXE, vaultPath: join(dir, 'vault.db'), appId: 'smoke', onLog: (l) => logs.push(l) });
  const { memory } = await v.userApi.write({ kind: 'knowledge', title: 'Standalone smoke', body: 'the exe works' });
  const r = await v.modelApi.recall({ query: 'standalone smoke', tokenBudget: 1000 });
  expect(r.memories.map((m) => m.id)).toContain(memory.id);
  const pid = v.pid()!;
  await v.close();
  expect(() => process.kill(pid, 0)).toThrow();
  // stderr held only the service's own log lines (no runtime warnings).
  for (const line of logs) expect(line).toMatch(/^\[memory-vault\] /);
}, 60000);
