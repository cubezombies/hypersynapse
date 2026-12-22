import Engine from 'better-sqlite3-multiple-ciphers';
import { nativeEngine } from './engine-file.js';

export type SqlValue = string | number | bigint | null | Uint8Array;

/** A vault key: 32 bytes as 64 lower-case hex characters. */
export type Key = string;

export interface Stmt {
  run(...args: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  /** The connection is busy until the loop ends: read everything with `all` before writing. */
  iterate(...args: unknown[]): IterableIterator<unknown>;
}

/** The engine stores undefined as NULL and spreads arrays; either is a bug in the caller, so it throws here. */
function checked(args: unknown[]): unknown[] {
  args.forEach((a, i) => {
    if (a === undefined || (typeof a === 'object' && a !== null && !(a instanceof Uint8Array))) {
      throw new TypeError(`parameter ${i + 1} cannot be stored in SQLite`);
    }
  });
  return args;
}

function checkKeyShape(key: Key): void {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new TypeError('a vault key is 64 hex characters');
}

/** Unlock a connection. It must come before any other statement; a wrong key shows up at the first read. */
function useKey(raw: Engine.Database, key: Key): void {
  checkKeyShape(key);
  raw.pragma("cipher='sqlcipher'");
  raw.pragma(`key="x'${key}'"`);
}

/** One SQLite connection. The only place the database engine is loaded, apart from the checkpoint worker. */
export class Db {
  private readonly raw: Engine.Database;

  constructor(path: string, opts: { readOnly?: boolean; key?: Key } = {}) {
    const native = nativeEngine();
    this.raw = new Engine(path, { readonly: opts.readOnly ?? false, ...(native && { nativeBinding: native as never }) });
    try {
      if (opts.key) useKey(this.raw, opts.key);
    } catch (error) {
      this.raw.close(); // or the file stays held
      throw error;
    }
  }

  get isTransaction(): boolean {
    return this.raw.inTransaction;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): Stmt {
    const s = this.raw.prepare(sql);
    return {
      run: (...args) => s.run(...checked(args)),
      get: (...args) => s.get(...checked(args)),
      all: (...args) => s.all(...checked(args)),
      iterate: (...args) => s.iterate(...checked(args))
    };
  }

  /** Encrypt this plain database file in place. Not crash-safe on its own: only for a copy nobody depends on. */
  encrypt(key: Key): void {
    checkKeyShape(key);
    this.raw.pragma('journal_mode=DELETE');
    this.raw.pragma("cipher='sqlcipher'");
    this.raw.pragma(`rekey="x'${key}'"`);
  }

  close(): void {
    this.raw.close();
  }
}
