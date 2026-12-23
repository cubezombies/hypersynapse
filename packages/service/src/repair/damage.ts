/**
 * Whether an error means the vault's file is damaged. A busy or full disk and read errors are not: the file may be
 * whole, and a repair would make things worse. A file that ends too soon is, and so is a search index that has lost its
 * own settings, which the engine reports without a code for it. No row is ever
 * written near the engine's limit, so one that is over it when read is nonsense. Looks through wrapped errors.
 */
export function isDamage(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth += 1) {
    const { code: c, message } = e as { code?: unknown; message?: unknown };
    const code = String(c ?? '');
    if ((e as { data?: { reason?: unknown } }).data?.reason === 'damaged') return true;
    if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || code === 'SQLITE_IOERR_SHORT_READ' || code === 'SQLITE_TOOBIG') return true;
    if (code === 'SQLITE_ERROR' && /^(invalid fts5 file format|vtable constructor failed)/.test(String(message))) return true;
  }
  return false;
}
