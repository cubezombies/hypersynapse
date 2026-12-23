import { test, expect } from 'vitest';
import { FORMAT_VERSION } from '@hypersynapse/protocol';
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, ctxOf, DAMAGE_KEY, fill, hurt, layoutOf, PAGE, put, seeded, type Seeded } from './damage.js';
import { randomBytes } from 'node:crypto';
import { memoryHash } from '../src/memory/hash.js';
import { removeMemory, writeMemory } from '../src/memory/memories.js';
import { Db } from '../src/store/sqlite.js';
import { salvage } from '../src/repair/salvage.js';
import { openVault } from '../src/store/db.js';

const N = 4000;
const made = new Map<string, Seeded>();

/** 4,000 memories, half of them written after the first page was last kept. */
function vault(key?: string): Seeded {
  const name = key ?? '';
  if (!made.has(name)) {
    const s = seeded(freshDir('salvage'), N / 2, { key });
    openVault(s.path, APP, { key }).close();
    const head = readFileSync(`${s.path}.head`);
    const v = openVault(s.path, APP, { key });
    s.ids.push(...fill(ctxOf(v), N / 2, N / 2));
    v.close();
    s.layout = layoutOf(s.path, key);
    writeHead(s.path, head);
    made.set(name, s);
  }
  const from = made.get(name)!;
  const path = join(freshDir('salvage'), 'vault.db');
  copyFileSync(from.path, path);
  copyFileSync(`${from.path}.head`, `${path}.head`);
  return { ...from, path };
}
const writeHead = (path: string, bytes: Buffer) => writeFileSync(`${path}.head`, bytes);

function read(s: Seeded) {
  const r = salvage(s.path, join(dirname(s.path), 'work'), s.key);
  if (!r) return null;
  const memories = r.tables.get('memories')!;
  const rows = [...memories.rows(), ...memories.loose()];
  const ids = new Set(rows.map((m) => m.id as string));
  // Whatever way a row was read, its text is exactly what was written.
  expect(rows.every((m) => m.content_hash === memoryHash(m as any))).toBe(true);
  expect(rows).toHaveLength(ids.size);
  const found = s.ids.filter((id) => ids.has(id)).length;
  const out = { found, extra: ids.size - found, complete: memories.complete(), format: r.format, appId: r.appId, live: r.looseAreLive };
  r.close();
  return out;
}

for (const key of [undefined, DAMAGE_KEY]) {
  const how = key ? 'encrypted' : 'plain';
  test(`a whole vault reads whole (${how})`, () => {
    expect(read(vault(key))).toEqual({ found: N, extra: 0, complete: true, format: FORMAT_VERSION, appId: 'vy', live: true });
  });
  test(`one bad page loses only the rows on it (${how})`, () => {
    const s = vault(key);
    hurt.tablePage(s);
    const r = read(s)!;
    expect(r.found).toBeGreaterThanOrEqual(N - 20);
    expect(r).toMatchObject({ extra: 0, complete: false });
  });
  test(`20 bad pages still give at least 3,800 (${how})`, () => {
    const s = vault(key);
    hurt.pages20(s);
    const r = read(s)!;
    expect(r.found).toBeGreaterThanOrEqual(3800);
    expect(r).toMatchObject({ extra: 0, complete: false });
  });
  test(`a bad index page loses nothing (${how})`, () => {
    const s = vault(key);
    hurt.indexPage(s);
    // Not complete: with the index gone, a memory damaged in its very id could not be told.
    expect(read(s)).toMatchObject({ found: N, extra: 0, complete: false });
  });
  test(`a wiped start is read with the kept first page (${how})`, () => {
    const s = vault(key);
    hurt.head(s);
    const r = read(s)!;
    expect(r).toMatchObject({ found: N, extra: 0 });
  });
  test(`a wiped start with no kept page still gives every memory (${how})`, () => {
    const s = vault(key);
    hurt.head(s);
    rmSync(`${s.path}.head`);
    expect(read(s)).toMatchObject({ found: N, extra: 0, complete: false, appId: 'vy' });
  });
  test(`a lost index page of the table itself loses nothing (${how})`, () => {
    const s = vault(key);
    const db = new Db(s.path, { readOnly: true, key });
    const inner = (db.prepare("SELECT pageno FROM dbstat WHERE name = 'memories' AND pagetype = 'internal'").all() as any[]).map((p) => p.pageno);
    db.close();
    for (const n of inner) put(s.path, (n - 1) * PAGE, randomBytes(PAGE));
    expect(read(s)).toMatchObject({ found: N, extra: 0, complete: false });
  });
  test(`memories longer than a page are read from the pages too (${how})`, () => {
    const s = vault(key);
    const v = openVault(s.path, APP, { key });
    const long = [5_000, 20_000, 60_000].map((n) => writeMemory(ctxOf(v), { kind: 'knowledge', title: `long ${n}`, body: 'é🦩 long text '.repeat(n / 13), origin: 'user', trust: 'trusted' }).memory.id);
    v.close();
    hurt.head(s);
    rmSync(`${s.path}.head`);
    expect(read({ ...s, ids: [...s.ids, ...long] })).toMatchObject({ found: N + 3, extra: 0 });
  });
  test(`deleted memories are not among them (${how})`, () => {
    const s = vault(key);
    const v = openVault(s.path, APP, { key });
    const gone = s.ids.slice(100, 1100);
    v.db.exec('BEGIN');
    for (const id of gone) removeMemory(ctxOf(v), id);
    v.db.exec('COMMIT');
    v.close();
    const whole = readFileSync(s.path);
    hurt.tablePage(s);
    expect(read({ ...s, ids: gone })).toMatchObject({ found: 0, live: true });
    // Cut short, the file has lost its list of free pages as well, and says that it cannot tell.
    writeFileSync(s.path, whole);
    hurt.cut(s);
    const r = read({ ...s, ids: gone })!;
    expect(r.found === 0 || !r.live).toBe(true);
  });
  test(`a file cut in half gives at least 1,500 (${how})`, () => {
    const s = vault(key);
    hurt.cut(s);
    const r = read(s)!;
    expect(r.found).toBeGreaterThanOrEqual(1500);
    expect(r).toMatchObject({ extra: 0, complete: false });
  });
  test(`memories only in the write log are found (${how})`, () => {
    const s = vault(key);
    const v = openVault(s.path, APP, { key });
    v.db.exec('PRAGMA wal_autocheckpoint=0');
    const late = fill(ctxOf(v), 50, N);
    const copy = join(freshDir('salvage'), 'vault.db');
    for (const suffix of ['', '-wal']) copyFileSync(s.path + suffix, copy + suffix);
    v.close();
    const t = { ...s, path: copy, ids: [...s.ids, ...late] };
    hurt.tablePage(t);
    const r = read(t)!;
    expect(r.found).toBeGreaterThanOrEqual(N + 50 - 20);
  });
  test(`the original keeps its bytes and gets no new files beside it (${how})`, () => {
    const s = vault(key);
    hurt.pages20(s);
    const before = readFileSync(s.path);
    const names = readdirSync(dirname(s.path));
    read(s);
    expect(readFileSync(s.path)).toEqual(before);
    expect(readdirSync(dirname(s.path)).filter((f) => f !== 'work')).toEqual(names);
    expect(readdirSync(join(dirname(s.path), 'work'))).toEqual([]);
  });
}

test('an encrypted vault opened without its key gives nothing', () => {
  const s = vault(DAMAGE_KEY);
  expect(read({ ...s, key: undefined })).toBeNull();
});
