import { test, expect } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createVault, encryptVault } from '../../client-ts/src/index.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');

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
  for (const line of logs) expect(line).toMatch(/^\[hypersynapse\] /);
}, 60000);

const ENGINE = join(dirname(EXE), 'hypersynapse-sqlite.node');
const folder = (...files: string[]) => {
  const dir = join(ROOT, 'tmp', `sea-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  for (const f of files) copyFileSync(f, join(dir, basename(f)));
  return dir;
};
const start = (dir: string, logs: string[] = []) =>
  createVault({ command: join(dir, basename(EXE)), vaultPath: join(dir, 'data', 'vault.db'), appId: 'smoke', onLog: (l) => logs.push(l) });

test.skipIf(!existsSync(EXE))('the packaged program is this version, and needs only its engine file beside it', async () => {
  const logs: string[] = [];
  const v = await start(folder(EXE, ENGINE), logs);
  expect(v.info.serviceVersion).toBe(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
  await v.modelApi.write({ kind: 'knowledge', title: 'Alone', body: 'in a folder' });
  expect((await v.modelApi.recall({ query: 'alone' })).memories).toHaveLength(1);
  await v.userApi.runHousekeeping({});
  await v.close();
  expect(logs.filter((l) => /fail|error/i.test(l))).toEqual([]);
}, 60000);

test.skipIf(!existsSync(EXE))('a missing or foreign engine file is reported in one sentence', async () => {
  await expect(start(folder(EXE))).rejects.toThrow(/^hypersynapse-sqlite\.node is missing[^\n]*$/);
  const dir = folder(EXE);
  writeFileSync(join(dir, 'hypersynapse-sqlite.node'), 'not it');
  await expect(start(dir)).rejects.toThrow(/^hypersynapse-sqlite\.node does not belong to this version of HyperSynapse[^\n]*$/);
}, 60000);

test.skipIf(!existsSync(EXE))('the packaged program encrypts an existing vault and opens it with the key', async () => {
  const dir = folder(EXE, ENGINE);
  const common = { command: join(dir, basename(EXE)), vaultPath: join(dir, 'data', 'vault.db'), appId: 'smoke' };
  const plain = await start(dir);
  await plain.modelApi.write({ kind: 'knowledge', title: 'zebracrossing', body: 'x' });
  await plain.close();
  const key = 'a1'.repeat(32);
  expect((await encryptVault({ ...common, key })).encrypted).toBe(true);
  expect(readFileSync(common.vaultPath).includes('zebra')).toBe(false);
  const v = await createVault({ ...common, key });
  expect((await v.modelApi.recall({ query: 'zebracrossing' })).memories).toHaveLength(1);
  await v.userApi.runHousekeeping({});
  await v.close();
}, 60000);

test.skipIf(!existsSync(EXE))('encrypting an encrypted vault without the engine file names the file, not the key', async () => {
  const whole = folder(EXE, ENGINE);
  const key = 'a1'.repeat(32);
  const vaultPath = join(whole, 'data', 'vault.db');
  await (await createVault({ command: join(whole, basename(EXE)), vaultPath, appId: 'smoke', key })).close();
  await expect(encryptVault({ command: join(folder(EXE), basename(EXE)), vaultPath, appId: 'smoke', key })).rejects.toThrow(/^hypersynapse-sqlite\.node is missing/);
}, 60000);

test.skipIf(!existsSync(EXE))('the packaged program checks the backups it makes', async () => {
  const v = await start(folder(EXE, ENGINE));
  const { file } = await v.userApi.backupNow({});
  expect((await v.userApi.listBackups({})).items.map((b) => [b.file, b.checked])).toEqual([[file, true]]);
  await v.close();
}, 60000);

test.skipIf(!existsSync(EXE))('the packaged program repairs a vault whose start was wiped', async () => {
  const dir = folder(EXE, ENGINE);
  const first = await start(dir);
  const { memory } = await first.userApi.write({ kind: 'knowledge', title: 'still here', body: 'after the damage' });
  await first.close();
  const path = join(dir, 'data', 'vault.db');
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.fill(0, 0, 4096));
  const v = await start(dir);
  expect(v.info.repaired).toMatchObject({ kept: 1, lost: 0 });
  expect((await v.userApi.get({ id: memory.id })).body).toBe('after the damage');
  await v.close();
}, 60000);
