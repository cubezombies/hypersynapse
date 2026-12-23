import { closeSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** The engine's page size, plain or encrypted. */
export const PAGE_BYTES = 4096;
export const headPath = (vaultPath: string) => `${vaultPath}.head`;

/**
 * Keep a copy of the vault's own first page beside it. Without that page nothing in the file can be read, and a backup's
 * does not fit: a backup is laid out differently. In an encrypted vault the page is encrypted, and so is the copy.
 * Only call it when the page in the file is known to be sound. Losing the copy costs nothing until it is needed, so
 * trouble writing it is not a failure.
 */
export function keepHead(vaultPath: string): void {
  const page = Buffer.alloc(PAGE_BYTES);
  try {
    const fd = openSync(vaultPath, 'r');
    try { if (readSync(fd, page, 0, PAGE_BYTES, 0) < PAGE_BYTES) return; } finally { closeSync(fd); }
    if (readHead(vaultPath)?.equals(page)) return;
    writeFileSync(`${headPath(vaultPath)}.new`, page, { flush: true });
    renameSync(`${headPath(vaultPath)}.new`, headPath(vaultPath));
  } catch { /* the one from before stays */ }
}

export function readHead(vaultPath: string): Buffer | null {
  try {
    const page = readFileSync(headPath(vaultPath));
    return page.length === PAGE_BYTES ? page : null;
  } catch {
    return null;
  }
}

/** The file it belongs to is being replaced: it must never be used on another one. */
export function dropHead(vaultPath: string): void {
  rmSync(headPath(vaultPath), { force: true });
}
