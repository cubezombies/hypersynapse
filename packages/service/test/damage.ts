import { closeSync, copyFileSync, openSync, readFileSync, statSync, truncateSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { openVault } from '../src/store/db.js';
import { Db, type Key } from '../src/store/sqlite.js';
import { appendEvent } from '../src/events/events.js';
import { memoryHash } from '../src/memory/hash.js';
import { newId } from '../src/ids.js';
import { freshDir } from './helpers.js';
import type { Ctx } from '../src/rpc/dispatch.js';

export const PAGE = 4096;
export const DAMAGE_KEY = 'd4'.repeat(32);
export const APP = 'vy';

/** Where each kind of page is, noted while the vault was whole. A damaged or encrypted file cannot be asked later. */
export interface Layout { tablePage: number; indexPage: number; pages: number; text: number }
export interface Seeded { path: string; ids: string[]; layout: Layout; key?: Key }

export const ctxOf = (v: ReturnType<typeof openVault>, now = () => new Date()): Ctx =>
  ({ db: v.db, readOnly: v.readOnly, appId: APP, formatVersion: v.formatVersion, now, vault: v });

/** `n` memories with their search index and event, put in directly: the ordinary way takes 2.5 ms each. */
export function fill(ctx: Ctx, n: number, from = 0): string[] {
  const ids: string[] = [];
  const at = ctx.now().toISOString();
  const memory = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id, last_used_at, content_hash)
    VALUES(?, 'knowledge', ?, ?, '[]', 'active', 'user', 'trusted', 1, ?, ?, ?, ?, ?)`);
  ctx.db.exec('BEGIN IMMEDIATE');
  for (let i = from; i < from + n; i += 1) {
    const id = newId();
    const m = { kind: 'knowledge', title: `memory number ${i}`, body: `body ${i} ${randomBytes(150).toString('hex')}`, tags: '[]' };
    memory.run(id, m.title, m.body, at, at, APP, at, memoryHash(m));
    appendEvent(ctx.db, { type: 'written', memoryId: id, data: { kind: 'knowledge' }, at: ctx.now() });
    ids.push(id);
  }
  ctx.db.exec('COMMIT');
  return ids;
}

/** Find the pages through a plain copy: `dbstat` gives page numbers, and an encrypted file keeps the same ones. */
export function layoutOf(path: string, key?: Key): Layout {
  const db = new Db(path, { readOnly: true, key });
  try {
    const leaf = (name: string, part: number) => {
      const pages = (db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY pageno").all(name) as Array<{ pageno: number }>).map((r) => r.pageno);
      return pages[Math.floor(pages.length * part)];
    };
    return {
      tablePage: leaf('memories', 0.5), indexPage: leaf('sqlite_autoindex_memories_1', 0.5), text: leaf('memories', 0.25),
      pages: Math.floor(statSync(path).size / PAGE)
    };
  } finally {
    db.close();
  }
}

const made = new Map<string, Seeded>();

/** A closed vault of `n` memories in `dir`. Made once per size and key in each test file, then copied. */
export function seeded(dir: string, n: number, { key }: { key?: Key } = {}): Seeded {
  const name = `${n}-${key ?? ''}`;
  if (!made.has(name)) made.set(name, make(freshDir('seed'), n, key));
  return copyOf(made.get(name)!, dir);
}

function make(dir: string, n: number, key?: Key): Seeded {
  const path = join(dir, 'vault.db');
  const v = openVault(path, APP, { key });
  const ids = fill(ctxOf(v), n);
  v.close();
  return { path, ids, layout: layoutOf(path, key), key };
}

export function put(path: string, at: number, bytes: Buffer): void {
  const fd = openSync(path, 'r+');
  try { writeSync(fd, bytes, 0, bytes.length, at); } finally { closeSync(fd); }
}

/** Every kind of damage, done to the closed vault file. */
export const hurt = {
  head: (s: Seeded) => put(s.path, 0, Buffer.alloc(PAGE)),
  cut: (s: Seeded) => truncateSync(s.path, Math.floor(s.layout.pages / 2) * PAGE),
  tablePage: (s: Seeded) => put(s.path, (s.layout.tablePage - 1) * PAGE, randomBytes(PAGE)),
  indexPage: (s: Seeded) => put(s.path, (s.layout.indexPage - 1) * PAGE, randomBytes(PAGE)),
  pages20: (s: Seeded) => {
    for (let i = 0; i < 20; i += 1) put(s.path, (5 + Math.floor(((i + 0.5) * (s.layout.pages - 10)) / 20)) * PAGE, randomBytes(PAGE));
  },
  /** 20 characters inside one body; in an encrypted vault the whole page is lost with it. */
  text: (s: Seeded) => {
    const at = (s.layout.text - 1) * PAGE;
    const page = readFileSync(s.path).subarray(at, at + PAGE);
    const body = page.lastIndexOf('body ');
    put(s.path, at + (body < 0 ? 3000 : body + 40), Buffer.from('XXXXXXXXXXXXXXXXXXXX'));
  }
} satisfies Record<string, (s: Seeded) => void>;
export type Hurt = keyof typeof hurt;

export function copyOf(s: Seeded, dir: string): Seeded {
  const path = join(dir, 'vault.db');
  copyFileSync(s.path, path);
  return { ...s, path };
}

export const count = (db: Db): number => (db.prepare('SELECT count(*) AS n FROM memories').get() as { n: number }).n;
