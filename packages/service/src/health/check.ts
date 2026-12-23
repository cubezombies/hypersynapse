import { spawnWorker } from '../store/worker.js';
import type { Key } from '../store/sqlite.js';

export interface FileCheck {
  ok: boolean;
  /** What the engine found wrong with the file itself, at most 20. */
  problems: string[];
  /** Memories whose text is not what was written. */
  badText: string[];
}

/**
 * Read a whole vault file and say whether it is sound, in a worker thread so that the service keeps answering.
 * Rejects when the check could not be done, which says nothing about the file.
 */
export function checkFile(path: string, key?: Key): Promise<FileCheck> {
  return new Promise((resolve, reject) => {
    const failed = (why: string) => reject(new Error(`the check could not run: ${why}`));
    const worker = spawnWorker('health-worker', { path, key });
    worker.once('message', (m: FileCheck & { failure?: string }) => (m.failure === undefined ? resolve(m) : failed(m.failure)));
    worker.once('error', (error: Error) => failed(error.message));
    worker.once('exit', () => failed('it stopped early'));
  });
}
