import { statSync } from 'node:fs';
import { test, expect } from 'vitest';
import { TEST_KEY } from './helpers.js';
import { vaultCtx } from './memHarness.js';
import { startCheckpointer } from '../src/store/checkpointer.js';

const pragma = (db: import('../src/store/sqlite.js').Db, sql: string) => db.prepare(sql).get() as Record<string, number>;

test('the checkpointer moves WAL checkpoints off the service thread and restores auto-checkpoint on stop', async () => {
  const { vault, ctx } = vaultCtx();
  const cp = startCheckpointer(ctx.db, vault.path, { intervalMs: 20, key: TEST_KEY });
  expect(pragma(ctx.db, 'PRAGMA wal_autocheckpoint').wal_autocheckpoint).toBe(0);
  ctx.db.exec('CREATE TABLE IF NOT EXISTS ckpt_probe(x TEXT)');
  const sizeBefore = statSync(vault.path).size;
  const ins = ctx.db.prepare('INSERT INTO ckpt_probe(x) VALUES(?)');
  for (let i = 0; i < 2000; i += 1) ins.run('x'.repeat(500));
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Only a checkpoint copies pages into the vault file; the service thread ran none.
  expect(statSync(vault.path).size - sizeBefore).toBeGreaterThan(500_000);
  await cp.stop();
  expect(pragma(ctx.db, 'PRAGMA wal_autocheckpoint').wal_autocheckpoint).toBe(1000);
  vault.close();
});
