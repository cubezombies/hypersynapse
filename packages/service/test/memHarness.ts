import { join } from 'node:path';
import { openVault, type OpenVault } from '../src/store/db.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import { freshDir, TEST_KEY } from './helpers.js';

export function vaultCtx(appId = 'vy'): { vault: OpenVault; ctx: Ctx } {
  const vault = openVault(join(freshDir('mem'), 'vault.db'), appId, { key: TEST_KEY });
  const ctx: Ctx = { db: vault.db, readOnly: false, appId, formatVersion: vault.formatVersion, now: () => new Date(), vault };
  return { vault, ctx };
}

export function catchErr(fn: () => unknown): any {
  try { fn(); } catch (error) { return error; }
  throw new Error('expected a throw');
}
