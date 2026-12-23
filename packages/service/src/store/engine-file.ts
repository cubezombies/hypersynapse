import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { isSea } from 'node:sea';
import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';

/** The database engine's native code. It ships beside the packaged program. */
export const ENGINE_FILE = 'hypersynapse-sqlite.node';

/** SHA-256 of the engine file this build was made with; the build script fills it in. */
declare const __ENGINE_SHA256__: string;

let checkedPath: string | undefined;

/**
 * Where the packaged program finds its engine, or undefined when running from source (the package finds its own).
 * The file is checked against the build before it is loaded: a file left over from another version, or put there
 * by something else, is never run.
 */
export function engineFile(): string | undefined {
  if (!isSea()) return undefined;
  if (checkedPath) return checkedPath;
  const path = join(dirname(process.execPath), ENGINE_FILE);
  const refuse = (why: string) => new VaultError(ERROR_CODES.INTERNAL, `${ENGINE_FILE} ${why}`, { reason: 'engine file' });
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? refuse(`is missing: it must be in the same folder as ${basename(process.execPath)}`)
      : refuse(`cannot be read: ${(error as Error).message}`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== __ENGINE_SHA256__) {
    throw refuse(`does not belong to this version of HyperSynapse: copy it again together with ${basename(process.execPath)}`);
  }
  checkedPath = path;
  return path;
}

let loaded: object | undefined;

/** The native engine to hand to the library, or undefined to let it find its own. */
export function nativeEngine(): object | undefined {
  const path = engineFile();
  if (path) loaded ??= createRequire(path)(path) as object;
  return loaded;
}
