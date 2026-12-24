import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createVault, type Vault } from '@hypersynapse/client';
import { ERROR_CODES, VaultError } from '@hypersynapse/protocol';

export const APP_ID = 'coding-tools';
export const EVERYWHERE = 'everywhere';
/** Nothing here asks a model by itself: questions are only handed out when the user has the tool learn. */
const DEFAULTS = { 'reflection.enabled': true, 'reflection.perDay': 40 };
const STILL_CLOSING_MS = 8000;

export interface VaultsOptions {
  home: string;
  /** The service program, and arguments before its own. */
  command: string;
  args?: string[];
  /** A vault is closed after this long without a call. */
  vaultIdleMs?: number;
  /** Each open vault is a process of its own. */
  mostOpen?: number;
  onLog?: (line: string) => void;
}

interface Open { vault: Promise<Vault>; busy: number; idle?: NodeJS.Timeout; last: number }

/** One vault file for everywhere and one for each project, open while they are used. Nothing crosses from one to the other. */
export function vaults(opts: VaultsOptions) {
  const { vaultIdleMs = 5 * 60_000, mostOpen = 8 } = opts;
  const open = new Map<string, Open>();
  const closing = new Map<string, Promise<void>>();
  let turn = 0;

  const fileOf = (id: string) => (id === EVERYWHERE ? join(opts.home, 'everywhere.db') : join(opts.home, 'projects', `${id}.db`));

  async function start(id: string): Promise<Vault> {
    await closing.get(id);
    mkdirSync(join(opts.home, 'projects'), { recursive: true, mode: 0o700 });
    // The service of a hub that was killed may still be closing the vault: that is waited for.
    for (const end = Date.now() + STILL_CLOSING_MS; ;) {
      try {
        return await createVault({ command: opts.command, args: opts.args, vaultPath: fileOf(id), appId: APP_ID, defaults: DEFAULTS, onLog: opts.onLog });
      } catch (error) {
        if (!(error instanceof VaultError && error.code === ERROR_CODES.VAULT_IN_USE) || Date.now() >= end) throw error;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  function close(id: string): Promise<void> {
    const o = open.get(id);
    if (!o) return closing.get(id) ?? Promise.resolve();
    clearTimeout(o.idle);
    open.delete(id);
    const done = o.vault.then((v) => v.close(), () => {}).finally(() => closing.delete(id));
    closing.set(id, done);
    return done;
  }

  const makeRoom = () => {
    const free = [...open].filter(([, o]) => !o.busy).sort(([, a], [, b]) => a.last - b.last);
    for (const [id] of free.slice(0, Math.max(0, open.size - mostOpen))) void close(id);
  };

  return {
    async use<T>(id: string, work: (vault: Vault) => Promise<T>): Promise<T> {
      let o = open.get(id);
      if (!o) {
        const made: Open = { vault: start(id), busy: 0, last: 0 };
        made.vault.catch((error) => {
          opts.onLog?.(`[hub] a vault did not open: ${(error as Error).message}`);
          if (open.get(id) === made) open.delete(id); // the next call tries again
        });
        open.set(id, o = made);
      }
      clearTimeout(o.idle);
      o.busy += 1;
      o.last = turn += 1;
      makeRoom();
      try {
        return await work(await o.vault);
      } finally {
        o.busy -= 1;
        if (!o.busy && open.get(id) === o) {
          o.idle = setTimeout(() => void close(id), vaultIdleMs);
          makeRoom();
        }
      }
    },
    closeAll: async () => { await Promise.all([...[...open.keys()].map(close), ...closing.values()]); }
  };
}
