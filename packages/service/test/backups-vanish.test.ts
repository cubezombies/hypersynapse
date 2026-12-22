import { test, expect, vi } from 'vitest';

// A backup removed between listing the folder and reading its size (rotation in another process, a user
// deleting it) must not make backup.list fail.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: ((path: string, opts?: unknown) => {
      if (String(path).includes('20260101000000')) {
        if ((opts as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      }
      return fs.statSync(path, opts as never);
    }) as typeof fs.statSync
  };
});

test('listBackups skips a backup that vanished while it was being listed', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { vaultCtx } = await import('./memHarness.js');
  const { backupDir, listBackups } = await import('../src/backup/backups.js');
  const { vault } = vaultCtx();
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'vault-20260101000000.db'), 'gone');
  writeFileSync(join(dir, 'vault-20260102000000.db'), 'here');
  expect(listBackups(vault.path).map((b) => b.file)).toEqual(['vault-20260102000000.db']);
  vault.close();
});
