import { test, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { join, resolve } from 'node:path';
import { readKeyLine } from '../src/rpc/keyline.js';
import { freshDir } from './helpers.js';

const KEY = 'a1'.repeat(32);
const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const MAIN = join(ROOT, 'packages', 'service', 'src', 'main.ts');
const run = (input: string, vault = join(freshDir('key'), 'vault.db')) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, '--vault', vault, '--app', 'vy', '--key-stdin'], { cwd: ROOT, windowsHide: true });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
    child.on('exit', (code) => done({ code, out }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
const line = (o: unknown) => JSON.stringify(o) + '\n';

test('requests sent right after the key line are not lost', async () => {
  const r = await run(line({ key: KEY.toUpperCase() }) + line({ jsonrpc: '2.0', id: 1, method: 'hello', params: { clientProtocol: '1.3.0' } }));
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out.split('\n').find((l) => l.startsWith('{'))!).result).toMatchObject({ encrypted: true });
  expect(r.out.toLowerCase()).not.toContain(KEY);
}, 30000);

test('a bad key line ends the service without repeating it', async () => {
  const bad = ['', '\n', line({ key: 'f'.repeat(63) }), line({ key: 'g'.repeat(64) }), `secretish${KEY}\n`, line({ nokey: KEY }), 'x'.repeat(100_000)];
  for (const r of await Promise.all(bad.map((b) => run(b)))) {
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out.split('\n').find((l) => l.startsWith('{'))!).fatal.code).toBe(1011);
    for (const s of ['ffffffff', 'gggggggg', 'secretish', KEY, 'xxxxxxxx']) expect(r.out).not.toContain(s);
  }
}, 60000);

test('nothing on the line in time is an error, and a key split over chunks is read', async () => {
  await expect(readKeyLine(new PassThrough(), 30)).rejects.toMatchObject({ code: 1011 });
  const input = new PassThrough();
  const key = readKeyLine(input, 1000);
  input.write('{"key":"' + KEY.slice(0, 20));
  input.write(KEY.slice(20) + '"}\nrest');
  expect(await key).toBe(KEY);
  expect(String(input.read())).toBe('rest');
});
