import Engine from 'better-sqlite3-multiple-ciphers';
import { nativeEngine } from './engine-file.js';

export type SqlValue = string | number | bigint | null | Uint8Array;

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

/** One SQLite connection. The only place the database engine is loaded, apart from the checkpoint worker. */
export class Db {
  private readonly raw: Engine.Database;

  constructor(path: string, opts: { readOnly?: boolean } = {}) {
    const native = nativeEngine();
    this.raw = new Engine(path, { readonly: opts.readOnly ?? false, ...(native && { nativeBinding: native as never }) });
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

  close(): void {
    this.raw.close();
  }
}
