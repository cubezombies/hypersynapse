import { writeFileSync, readFileSync, unlinkSync, statSync, readlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';

/** An empty or unreadable lock this young may be one another process is still writing, or was killed while writing. */
const UNREADABLE_GRACE_MS = 5000;

interface Holder { pid: number; exe?: string; raw: string }

/** The text of every lock this process holds, shared by all copies of this module in it. */
const held: Set<string> = ((globalThis as any)[Symbol.for('hypersynapse.locks')] ??= new Set<string>());

const norm = (name: string) => basename(name).toLowerCase();

/** The program a pid is running, or null if it cannot be told. */
function imageOf(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH', '/FI', `PID eq ${pid}`], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = /^"([^"]+)","(\d+)"/m.exec(out);
      return m && Number(m[2]) === pid ? norm(m[1]) : null;
    }
    try { return norm(readlinkSync(`/proc/${pid}/exe`)); } catch { /* not Linux */ }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 5000 }).trim();
    return out ? norm(out) : null;
  } catch {
    return null;
  }
}

function alive(holder: Holder): boolean {
  // Our own pid in a lock we did not take: an earlier process had the same pid, as after each start of a container.
  if (holder.pid === process.pid) return held.has(holder.raw);
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  // The pid exists. If the lock names its program and that pid now runs another one, the pid was reused.
  if (!holder.exe) return true;
  const image = imageOf(holder.pid);
  return image === null || image === norm(holder.exe);
}

function readLock(lockPath: string): { holder: Holder | null; raw: string | null } {
  let raw: string;
  try { raw = readFileSync(lockPath, 'utf8'); } catch { return { holder: null, raw: null }; }
  try {
    const parsed = JSON.parse(raw);
    if (!Number.isInteger(parsed?.pid) || parsed.pid <= 0) return { holder: null, raw };
    return { holder: { pid: parsed.pid, exe: typeof parsed.exe === 'string' ? parsed.exe : undefined, raw }, raw };
  } catch {
    return { holder: null, raw };
  }
}

function youngerThanGrace(lockPath: string): boolean {
  try { return Date.now() - statSync(lockPath).mtimeMs < UNREADABLE_GRACE_MS; } catch { return false; }
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The lock, once it can be read or has stayed unreadable for too long to be still in the writing. */
function settledLock(lockPath: string): ReturnType<typeof readLock> {
  const end = Date.now() + UNREADABLE_GRACE_MS + 1000; // a clock set back must not make this wait for ever
  let lock = readLock(lockPath);
  while (!lock.holder && youngerThanGrace(lockPath) && Date.now() < end) {
    sleep(50);
    lock = readLock(lockPath);
  }
  return lock;
}

/**
 * Take the vault's lockfile (`${dbPath}.lock`). A lock left by a process that no longer exists (or whose pid
 * now runs another program), or one that stays unreadable past a short grace period, is stale and is
 * replaced. Returns the release function.
 */
export function acquireLock(dbPath: string): () => void {
  const lockPath = `${dbPath}.lock`;
  const body = JSON.stringify({ pid: process.pid, exe: basename(process.execPath), startedAt: new Date().toISOString(), id: randomUUID() });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, body, { flag: 'wx' });
      held.add(body);
      return () => {
        held.delete(body);
        if (readLock(lockPath).raw === body) {
          try { unlinkSync(lockPath); } catch { /* already gone */ }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const { holder, raw } = settledLock(lockPath);
      if (holder ? alive(holder) : youngerThanGrace(lockPath)) {
        throw new VaultError(ERROR_CODES.VAULT_IN_USE, 'the vault is open in another process', holder ? { pid: holder.pid } : { reason: 'lock being written' });
      }
      // Remove it only if it is still the lock judged stale, not one another process has just taken.
      if (readLock(lockPath).raw === raw) {
        try { unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
      }
    }
  }
  throw new VaultError(ERROR_CODES.VAULT_IN_USE, 'the vault lock could not be taken');
}
