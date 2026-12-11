import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { VaultError, ERROR_CODES } from '@memory-vault/protocol';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHolder(lockPath: string): { pid: number } | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? { pid: parsed.pid } : null;
  } catch {
    return null;
  }
}

/**
 * Take the vault's lockfile (`${dbPath}.lock`). A lock left by a process that no longer exists, or one
 * that cannot be read, is stale and is replaced. Returns the release function.
 */
export function acquireLock(dbPath: string): () => void {
  const lockPath = `${dbPath}.lock`;
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, body, { flag: 'wx' });
      return () => {
        if (readHolder(lockPath)?.pid === process.pid) {
          try { unlinkSync(lockPath); } catch { /* already gone */ }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = readHolder(lockPath);
      if (holder && alive(holder.pid)) {
        throw new VaultError(ERROR_CODES.VAULT_IN_USE, 'the vault is open in another process', { pid: holder.pid });
      }
      try { unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
    }
  }
  throw new VaultError(ERROR_CODES.VAULT_IN_USE, 'the vault lock could not be taken');
}
