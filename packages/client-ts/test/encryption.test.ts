import { test, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createVault, encryptVault, type Vault } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const SERVICE = { command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] };
const KEY = 'a1'.repeat(32);
const dir = () => {
  const d = join(ROOT, 'tmp', `clientkey-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const opened: Vault[] = [];
afterEach(async () => { while (opened.length) await opened.pop()!.close().catch(() => {}); });
const logs: string[] = [];
const open = async (vaultPath: string, key?: Uint8Array | string) => {
  const v = await createVault({ ...SERVICE, vaultPath, appId: 'test', key, onLog: (l) => logs.push(l) });
  opened.push(v);
  return v;
};
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e) => e);

test('an encrypted vault opens through the client, hello says so, and it reopens by itself', async () => {
  const path = join(dir(), 'vault.db');
  const v = await open(path, new Uint8Array(Buffer.from(KEY, 'hex')));
  expect(v.info.encrypted).toBe(true);
  await v.modelApi.write({ kind: 'knowledge', title: 'zebracrossing', body: 'x' });
  const old = v.pid()!;
  if (process.platform === 'win32') {
    const cmd = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${old}").CommandLine`], { encoding: 'utf8' });
    expect(cmd).toContain('--key-stdin');
    expect(cmd).not.toContain(KEY);
  }
  process.kill(old, 'SIGKILL');
  while (v.pid() === old) await new Promise((r) => setTimeout(r, 10));
  expect((await v.modelApi.recall({ query: 'zebracrossing' })).memories).toHaveLength(1);
  await v.close();
  expect(readFileSync(path).includes('zebracrossing')).toBe(false);

  const errors = [await failure(open(path)), await failure(open(path, 'b2'.repeat(32)))];
  expect(errors.map((e) => e.code)).toEqual([1011, 1012]);
  expect((await (await open(path, KEY.toUpperCase())).modelApi.list({})).items).toHaveLength(1);
  expect(JSON.stringify([logs, errors.map((e) => [e.message, e.stack, e.data])]).toLowerCase()).not.toContain(KEY);
}, 60000);

test('a vault without a key says it is not encrypted', async () => {
  expect((await open(join(dir(), 'vault.db'))).info.encrypted).toBe(false);
}, 30000);

test('the client refuses a key of the wrong size before starting anything', async () => {
  for (const key of ['', 'abc', 'g'.repeat(64), new Uint8Array(16), new Uint8Array(0)]) {
    const e = await failure(createVault({ command: 'no-such-program', vaultPath: join(dir(), 'v.db'), appId: 'test', key }));
    expect(e).toMatchObject({ code: -32602 });
    if (key.length > 3) expect(e.message).not.toContain(String(key));
  }
});

test('a service too old to encrypt is refused rather than trusted with a plain vault', async () => {
  const d = dir();
  const fake = join(d, 'old.mjs');
  writeFileSync(fake, `import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l);
      if (m.method === 'hello') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { serviceVersion: '0.4.0', protocolVersion: '1.2.0', formatVersion: 3, appId: 'test', readOnly: false } })); });`);
  const e = await failure(createVault({ command: process.execPath, args: [fake], vaultPath: join(d, 'v.db'), appId: 'test', key: KEY }));
  expect(e.message).toContain('cannot encrypt');
}, 30000);

test('encryptVault turns a plain vault into an encrypted one, and says why when it cannot', async () => {
  const vaultPath = join(dir(), 'vault.db');
  const plain = await open(vaultPath);
  await plain.modelApi.write({ kind: 'knowledge', title: 'zebracrossing', body: 'x' });
  await plain.userApi.backupNow({}).catch(() => {}); // the service may have just made its first one, in the same second
  const [{ file }] = (await plain.userApi.listBackups({})).items;
  const common = { ...SERVICE, vaultPath, appId: 'test', key: new Uint8Array(Buffer.from(KEY, 'hex')) };
  expect(await failure(encryptVault(common))).toMatchObject({ code: 1004 });
  await plain.close();
  expect(await failure(encryptVault({ ...common, key: 'short' }))).toMatchObject({ code: -32602 });

  const backup = join(vaultPath, '..', 'backups', file);
  expect(await encryptVault({ ...common, removePlainBackups: true })).toEqual({ encrypted: true, plainBackups: [backup], removed: [backup] });
  expect((await (await open(vaultPath, KEY)).modelApi.recall({ query: 'zebracrossing' })).memories).toHaveLength(1);
}, 60000);

test('encryptVault refuses a service that cannot encrypt or cannot start', async () => {
  const d = dir();
  const fake = join(d, 'old.mjs');
  writeFileSync(fake, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); console.log('{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{}}');");
  const common = { vaultPath: join(d, 'v.db'), appId: 'test', key: KEY };
  expect((await failure(encryptVault({ ...common, command: process.execPath, args: [fake] }))).message).toContain('cannot encrypt');
  expect((await failure(encryptVault({ ...common, command: join(d, 'missing.exe') }))).message).toContain('could not be started');
}, 30000);

test('when the service dies without an answer, encryptVault says to keep the key', async () => {
  const d = dir();
  const fake = join(d, 'dies.mjs');
  writeFileSync(fake, "process.stdin.resume(); process.stdin.on('end', () => process.exit(3));");
  const e = await failure(encryptVault({ command: process.execPath, args: [fake], vaultPath: join(d, 'v.db'), appId: 'test', key: KEY }));
  expect(e.message).toMatch(/may already be encrypted.*keep the key/);
}, 30000);
