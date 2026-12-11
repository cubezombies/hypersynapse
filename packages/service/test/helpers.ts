import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Test files live under the repo's tmp/ (git-ignored), never the system temp folder.
const ROOT = resolve(import.meta.dirname, '..', '..', '..', 'tmp');

export function freshDir(name: string): string {
  const dir = join(ROOT, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}
