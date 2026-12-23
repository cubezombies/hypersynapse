/**
 * Whether an error means the vault's file is damaged. A busy or full disk and read errors are not: the file may be
 * whole, and a repair would make things worse. A file that ends too soon is. Looks through wrapped errors.
 */
export function isDamage(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth += 1) {
    const code = String((e as { code?: unknown }).code ?? '');
    if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || code === 'SQLITE_IOERR_SHORT_READ') return true;
  }
  return false;
}
