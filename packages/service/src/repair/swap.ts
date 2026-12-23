import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dropHead, keepHead } from './head.js';
import { basename, dirname, join } from 'node:path';

/** The file that waits to take the vault's place. One found without a note is a leftover. */
export const freshPath = (vaultPath: string) => `${vaultPath}.fresh`;
/** Where a repair works. Nothing in it outlives the repair. */
export const workDir = (vaultPath: string) => `${vaultPath}.repairing`;
const notePath = (vaultPath: string) => `${vaultPath}.swap.json`;
export const damagedDir = (vaultPath: string) => join(dirname(vaultPath), 'damaged');
const baseName = (vaultPath: string) => basename(vaultPath).replace(/\.db$/i, '');
const SIDE = ['-wal', '-shm'];

export interface DamagedFile { file: string; at: Date; bytes: number }
export type SwapStep = 'noted' | 'moved' | 'placed';

/** This vault's own files set aside, newest first. `bytes` counts the write log kept beside each. */
export function damagedFiles(vaultPath: string): DamagedFile[] {
  const dir = damagedDir(vaultPath);
  const prefix = `${baseName(vaultPath)}-`;
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: DamagedFile[] = [];
  // A write log can be left without its file.
  for (const file of new Set(names.map((n) => n.replace(/-(wal|shm)$/, '')))) {
    const m = file.startsWith(prefix) ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.db$/.exec(file.slice(prefix.length)) : null;
    const size = (name: string) => statSync(join(dir, name), { throwIfNoEntry: false })?.size;
    if (!m) continue;
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
    out.push({ file, at: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), bytes: (size(file) ?? 0) + (size(`${file}-wal`) ?? 0) });
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** The name the vault file will get when it is set aside now. */
export function nextDamagedName(vaultPath: string, now: Date): string {
  for (let at = now.getTime(); ; at += 1000) {
    const file = `${baseName(vaultPath)}-${new Date(at).toISOString().replace(/\D/g, '').slice(0, 14)}.db`;
    if (!existsSync(join(damagedDir(vaultPath), file)) && !existsSync(join(damagedDir(vaultPath), `${file}-wal`))) return file;
  }
}

const HELD = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Files are half moved. The note and the new file stay, so that the next start can complete the swap. */
class Stuck extends Error {}

type Rename = (from: string, to: string) => void;

/** On Windows a virus scanner or a backup program can hold a file for a moment. */
function patient(rename: Rename, waitMs: number): Rename {
  return (from, to) => {
    const end = Date.now() + waitMs;
    for (;;) {
      try { return rename(from, to); } catch (error) {
        if (!HELD.has((error as NodeJS.ErrnoException).code ?? '') || Date.now() >= end) throw error;
        sleep(50);
      }
    }
  };
}

function flush(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Make renames in a folder last through a power cut. Windows has no such call, and needs none. */
function flushDir(dir: string): void {
  if (process.platform === 'win32') return;
  try {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* not every file system allows it */ }
}

/** Remove the new file, unless a swap that got stuck still needs it. */
export function dropFresh(vaultPath: string): void {
  if (existsSync(notePath(vaultPath))) return;
  for (const suffix of ['', '-journal', ...SIDE, '.head']) rmSync(freshPath(vaultPath) + suffix, { force: true, maxRetries: 5, retryDelay: 100 });
}

/** Move the vault and its write log aside. Undone if any part of it cannot be moved; `Stuck` if that fails too. */
function setAside(vaultPath: string, damagedFile: string, rename: Rename): () => void {
  const target = join(damagedDir(vaultPath), damagedFile);
  mkdirSync(dirname(target), { recursive: true });
  const moved: Array<[string, string]> = [];
  const undo = () => {
    try { for (const [from, to] of moved.splice(0).reverse()) rename(to, from); } catch (error) { throw new Stuck('the vault could neither be replaced nor put back; the next start completes it', { cause: error }); }
  };
  try {
    for (const suffix of ['', '-wal']) {
      if (!existsSync(vaultPath + suffix)) continue;
      rename(vaultPath + suffix, target + suffix);
      moved.push([vaultPath + suffix, target + suffix]);
    }
    rmSync(`${vaultPath}-shm`, { force: true });
  } catch (error) {
    undo();
    throw error;
  }
  return undo;
}

/**
 * Put `fresh` (a closed, whole vault at `freshPath(vaultPath)`) in the vault's place and keep the old file in `damaged/`.
 * The caller holds the vault's lock and has closed it. A note on disk covers the time between the two moves, so that
 * after a crash `finishSwap` completes it and no start ever finds the vault missing. A failure puts everything back.
 */
export function swapIn(vaultPath: string, fresh: string, now: Date, o: {
  damagedFile?: string; onStep?: (step: SwapStep) => void; rename?: Rename; waitMs?: number;
} = {}): { damagedFile: string } {
  const damagedFile = o.damagedFile ?? nextDamagedName(vaultPath, now);
  const rename = patient(o.rename ?? renameSync, o.waitMs ?? 5000);
  flush(fresh);
  const note = notePath(vaultPath);
  writeFileSync(note, JSON.stringify({ damagedFile }), { flush: true });
  flushDir(dirname(vaultPath));
  o.onStep?.('noted');

  let undo: (() => void) | null = null;
  try {
    undo = setAside(vaultPath, damagedFile, rename);
  } catch (error) {
    if (!(error instanceof Stuck)) rmSync(note, { force: true });
    throw error;
  }
  o.onStep?.('moved');
  try {
    rename(fresh, vaultPath);
  } catch (error) {
    undo();
    rmSync(note, { force: true });
    throw error;
  }
  flushDir(dirname(vaultPath));
  flushDir(damagedDir(vaultPath));
  o.onStep?.('placed');
  dropHead(vaultPath);
  keepHead(vaultPath);
  rmSync(note, { force: true });
  return { damagedFile };
}

/** Whether a crash cut a swap short. */
export const swapPending = (vaultPath: string) => existsSync(notePath(vaultPath));

/** Complete a swap that a crash cut short, and clear what an unfinished one left. True if there was one to complete. */
export function finishSwap(vaultPath: string): boolean {
  rmSync(workDir(vaultPath), { recursive: true, force: true });
  const note = notePath(vaultPath);
  const fresh = freshPath(vaultPath);
  let damagedFile: string | null = null;
  try { damagedFile = basename(String(JSON.parse(readFileSync(note, 'utf8')).damagedFile)); } catch { /* no note, or one cut short before anything moved */ }
  if (!damagedFile) {
    for (const suffix of ['', '-journal', ...SIDE]) rmSync(fresh + suffix, { force: true });
    rmSync(note, { force: true });
    return false;
  }
  if (existsSync(fresh)) {
    const rename = patient(renameSync, 5000);
    setAside(vaultPath, damagedFile, rename);
    rename(fresh, vaultPath);
    flushDir(dirname(vaultPath));
  } else if (!existsSync(vaultPath)) {
    // Nothing to take its place: a damaged vault is better than an empty one.
    const aside = join(damagedDir(vaultPath), damagedFile);
    const rename = patient(renameSync, 5000);
    for (const suffix of ['-wal', '']) if (existsSync(aside + suffix)) rename(aside + suffix, vaultPath + suffix);
    rmSync(note, { force: true });
    return true;
  }
  dropHead(vaultPath);
  keepHead(vaultPath);
  rmSync(note, { force: true });
  return true;
}
