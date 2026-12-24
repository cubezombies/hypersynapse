import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'vite';

// Tests make their folders under tmp/ as <name>-<pid>-<time>-<random>. Clear them before and after each run,
// leaving anything else in tmp/ alone.
const TMP = resolve(import.meta.dirname, 'tmp');
const TEST_DIR = /^[a-z][a-z0-9-]*-\d+-\d{10,}(-[a-z0-9]+)?$/;

function clear(): void {
  let names: string[];
  try { names = readdirSync(TMP); } catch { return; }
  for (const name of names) {
    if (TEST_DIR.test(name)) rmSync(join(TMP, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function setup(): Promise<() => void> {
  clear();
  // The memory window's tests show the page as it is now.
  await build({ root: resolve(import.meta.dirname, 'packages', 'ui'), logLevel: 'error' });
  return clear;
}
