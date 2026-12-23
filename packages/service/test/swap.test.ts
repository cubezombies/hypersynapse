import { test, expect } from 'vitest';
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, count, seeded } from './damage.js';
import { openVault } from '../src/store/db.js';
import { damagedFiles, finishSwap, swapIn } from '../src/repair/swap.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');

/** A vault of 5 memories, and a whole one of 8 waiting to take its place. */
function pair() {
  const dir = freshDir('swap');
  const { path } = seeded(dir, 5);
  const other = seeded(freshDir('swapnew'), 8).path;
  const fresh = `${path}.fresh`;
  copyFileSync(other, fresh);
  return { dir, path, fresh, old: readFileSync(path), bytes: readFileSync(fresh) };
}
const crash = (at: string) => (step: string) => { if (step === at) throw new Error('crash'); };
const busy = () => Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' });

test('the new file takes the place, the old one and its write log are kept', () => {
  const p = pair();
  writeFileSync(`${p.path}-wal`, 'log');
  const { damagedFile } = swapIn(p.path, p.fresh, NOW);
  expect(damagedFile).toBe('vault-20260601120000.db');
  expect(readFileSync(p.path)).toEqual(p.bytes);
  expect(readFileSync(join(p.dir, 'damaged', damagedFile))).toEqual(p.old);
  expect(readFileSync(join(p.dir, 'damaged', `${damagedFile}-wal`), 'utf8')).toBe('log');
  expect(readdirSync(p.dir).sort()).toEqual(['damaged', 'vault.db', 'vault.db.head']);
  expect(damagedFiles(p.path)).toEqual([{ file: damagedFile, at: NOW, bytes: p.old.length + 3 }]);
});

for (const step of ['noted', 'moved', 'placed'] as const) {
  test(`a crash after "${step}" ends with the new file in place and the old one kept`, () => {
    const p = pair();
    expect(() => swapIn(p.path, p.fresh, NOW, { onStep: crash(step) })).toThrow('crash');
    expect(finishSwap(p.path)).toBe(true);
    expect(readFileSync(p.path)).toEqual(p.bytes);
    expect(damagedFiles(p.path)).toHaveLength(1);
    expect(readFileSync(join(p.dir, 'damaged', damagedFiles(p.path)[0].file))).toEqual(p.old);
    expect(finishSwap(p.path)).toBe(false);
  });
}

test('after a crash the vault is never a new, empty one', () => {
  const p = pair();
  expect(() => swapIn(p.path, p.fresh, NOW, { onStep: crash('moved') })).toThrow('crash');
  expect(existsSync(p.path)).toBe(false);
  const v = openVault(p.path, APP);
  expect(count(v.db)).toBe(8);
  v.close();
});

test('a new file left over without a note is thrown away', () => {
  const p = pair();
  expect(finishSwap(p.path)).toBe(false);
  expect(existsSync(p.fresh)).toBe(false);
  expect(readFileSync(p.path)).toEqual(p.old);
});

test('a file held open for a moment is waited for', () => {
  const p = pair();
  const until = Date.now() + 400;
  swapIn(p.path, p.fresh, NOW, { rename: (a, b) => { if (Date.now() < until) throw busy(); renameSync(a, b); } });
  expect(readFileSync(p.path)).toEqual(p.bytes);
});

test('a file that stays held leaves the vault as it was', () => {
  for (const held of ['vault.db', 'vault.db-wal', 'vault.db.fresh']) {
    const p = pair();
    writeFileSync(`${p.path}-wal`, '');
    const rename = (a: string, b: string) => { if (a === join(dirname(p.path), held)) throw busy(); renameSync(a, b); };
    expect(() => swapIn(p.path, p.fresh, NOW, { rename, waitMs: 100 })).toThrow('EBUSY');
    expect(readFileSync(p.path)).toEqual(p.old);
    expect(existsSync(`${p.path}-wal`)).toBe(true);
    expect(existsSync(`${p.path}.swap.json`)).toBe(false);
    expect(damagedFiles(p.path)).toEqual([]);
  }
});

test('two vaults in one folder keep their own damaged files', () => {
  const p = pair();
  swapIn(p.path, p.fresh, NOW);
  expect(damagedFiles(join(p.dir, 'other.db'))).toEqual([]);
  expect(damagedFiles(join(p.dir, 'vault-2026.db'))).toEqual([]);
});
