import { createDecipheriv } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import type { Key, SqlValue } from '../store/sqlite.js';
import { PAGE_BYTES } from './head.js';

/**
 * Reads table rows straight from the pages of a vault file, without the engine. The engine finds rows through the pages
 * that index a table; when one of those is gone, everything below it is out of its reach although it is still there.
 * Follows https://www.sqlite.org/fileformat2.html. What comes back may be stale or nonsense: the caller checks it.
 */

/** At the end of every page of an encrypted vault: 16 bytes the page was encrypted with, and a 64-byte check. */
const CIPHER_RESERVE = 80;
/** The first page starts with 16 bytes for the key and 8 left as they are; the rest is encrypted, in blocks of 16. */
const FIRST_CLEAR = 24;
const BLOCK = 16;
const LEAF = 0x0d;
/** A memory's text is far below this; a longer one is a sign of nonsense. */
const MOST_PAYLOAD = 64 * 1024 * 1024;

export interface PageRow { rowid: number; values: SqlValue[] }

export interface PageReader {
  /** Every row on every page that holds table rows. */
  rows(): Generator<PageRow>;
  /** Whether pages the vault had given up could be told apart. If not, deleted rows may be among the others. */
  freeKnown: boolean;
  close(): void;
}

/** The last committed version of each page in the write log. */
function logPages(walPath: string): Map<number, Buffer> {
  const found = new Map<number, Buffer>();
  let log: Buffer;
  try { log = readFileSync(walPath); } catch { return found; }
  if (log.length < 32) return found;
  const waiting = new Map<number, Buffer>();
  for (let at = 32; at + 24 + PAGE_BYTES <= log.length; at += 24 + PAGE_BYTES) {
    // Frames left from before the log was last restarted carry another mark.
    if (!log.subarray(at + 8, at + 16).equals(log.subarray(16, 24))) break;
    waiting.set(log.readUInt32BE(at), log.subarray(at + 24, at + 24 + PAGE_BYTES));
    if (log.readUInt32BE(at + 4)) { // the last page of a transaction
      for (const [n, page] of waiting) found.set(n, page);
      waiting.clear();
    }
  }
  return found;
}

function varint(b: Buffer, at: number): [value: number, next: number] {
  let v = 0;
  for (let i = 0; i < 8; i += 1) {
    const byte = b[at + i];
    if (byte === undefined) throw new RangeError('past the end');
    v = v * 128 + (byte & 0x7f);
    if (byte < 0x80) return [v, at + i + 1];
  }
  return [v * 256 + b[at + 8], at + 9];
}

function value(b: Buffer, at: number, type: number): [SqlValue, number] {
  const need = (n: number) => { if (at + n > b.length) throw new RangeError('past the end'); return at + n; };
  if (type === 0) return [null, at];
  if (type >= 1 && type <= 4) return [b.readIntBE(at, type), need(type)];
  if (type === 5) return [b.readIntBE(at, 6), need(6)];
  if (type === 6) return [Number(b.readBigInt64BE(at)), need(8)];
  if (type === 7) return [b.readDoubleBE(at), need(8)];
  if (type === 8 || type === 9) return [type - 8, at];
  if (type < 12) throw new RangeError('no such type');
  const end = need(Math.floor((type - 12) / 2));
  return [type % 2 ? b.toString('utf8', at, end) : new Uint8Array(b.subarray(at, end)), end];
}

function record(payload: Buffer): SqlValue[] {
  const [headerEnd, first] = varint(payload, 0);
  if (headerEnd > payload.length) throw new RangeError('past the end');
  const out: SqlValue[] = [];
  let at = headerEnd;
  for (let h = first; h < headerEnd;) {
    const [type, next] = varint(payload, h);
    h = next;
    const [v, end] = value(payload, at, type);
    out.push(v);
    at = end;
  }
  return out;
}

export function readPages(path: string, key?: Key): PageReader {
  const fd = openSync(path, 'r');
  const inFile = Math.ceil(fstatSync(fd).size / PAGE_BYTES);
  const log = logPages(`${path}-wal`);
  const usable = PAGE_BYTES - (key ? CIPHER_RESERVE : 0);
  const secret = key ? Buffer.from(key, 'hex') : null;

  const page = (n: number): Buffer => {
    let raw = log.get(n);
    if (!raw) {
      raw = Buffer.alloc(PAGE_BYTES);
      if (n < 1 || readSync(fd, raw, 0, PAGE_BYTES, (n - 1) * PAGE_BYTES) < PAGE_BYTES) throw new RangeError('no such page');
    }
    if (!secret) return raw;
    const from = n === 1 ? FIRST_CLEAR : 0;
    const to = from + Math.floor((usable - from) / BLOCK) * BLOCK;
    const d = createDecipheriv('aes-256-cbc', secret, raw.subarray(usable, usable + BLOCK)).setAutoPadding(false);
    const out = Buffer.from(raw);
    d.update(raw.subarray(from, to)).copy(out, from);
    return out;
  };

  /** Pages on the vault's list of free ones, or null when the list cannot be followed. */
  const freePages = (): Set<number> | null => {
    const free = new Set<number>();
    try {
      const head = page(1);
      // The page size and three numbers that are the same in every file: is this a first page at all?
      if (head.readUInt16BE(16) !== PAGE_BYTES || head[21] !== 64 || head[22] !== 32 || head[23] !== 32) return null;
      const total = head.readUInt32BE(36);
      for (let trunk = head.readUInt32BE(32); trunk; ) {
        if (free.has(trunk)) return null;
        free.add(trunk);
        const p = page(trunk);
        const count = p.readUInt32BE(4);
        if (count > usable / 4 - 2) return null;
        for (let i = 0; i < count; i += 1) free.add(p.readUInt32BE(8 + i * 4));
        trunk = p.readUInt32BE(0);
      }
      return free.size === total ? free : null;
    } catch {
      return null;
    }
  };
  const free = freePages();

  const payload = (p: Buffer, at: number, size: number): Buffer => {
    if (size > Math.min(MOST_PAYLOAD, (inFile + log.size) * PAGE_BYTES)) throw new RangeError('too long');
    const most = usable - 35;
    if (size <= most) {
      if (at + size > usable) throw new RangeError('past the end');
      return p.subarray(at, at + size);
    }
    const least = Math.floor(((usable - 12) * 32) / 255) - 23;
    const fit = least + ((size - least) % (usable - 4));
    const local = fit <= most ? fit : least;
    const parts = [p.subarray(at, at + local)];
    const been = new Set<number>();
    let left = size - local;
    for (let next = p.readUInt32BE(at + local); left > 0;) {
      if (been.has(next)) throw new RangeError('runs in a circle');
      been.add(next);
      const more = page(next);
      const take = Math.min(left, usable - 4);
      parts.push(more.subarray(4, 4 + take));
      left -= take;
      next = more.readUInt32BE(0);
    }
    return Buffer.concat(parts);
  };

  function* rows(): Generator<PageRow> {
    const last = Math.max(inFile, ...log.keys());
    for (let n = 2; n <= last; n += 1) {
      if (free?.has(n)) continue;
      let p: Buffer;
      try { p = page(n); } catch { continue; }
      if (p[0] !== LEAF) continue;
      const cells = p.readUInt16BE(3);
      if (8 + cells * 2 > usable) continue;
      for (let i = 0; i < cells; i += 1) {
        let row: PageRow;
        try {
          const [size, afterSize] = varint(p, p.readUInt16BE(8 + i * 2));
          const [rowid, start] = varint(p, afterSize);
          row = { rowid, values: record(payload(p, start, size)) };
        } catch { continue; } // not a row, or one that runs into a lost page
        yield row;
      }
    }
  }
  return { rows, freeKnown: free !== null, close: () => closeSync(fd) };
}
