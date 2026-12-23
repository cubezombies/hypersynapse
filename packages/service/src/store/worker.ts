import { getAsset, isSea } from 'node:sea';
import { Worker } from 'node:worker_threads';
import { engineFile } from './engine-file.js';

const SOURCES = { 'checkpoint-worker': './checkpoint-worker.cjs', 'health-worker': '../health/health-worker.cjs' } as const;

/** The packaged program carries each worker's bundled source inside itself; from source it is a file. */
export function spawnWorker(name: keyof typeof SOURCES, data: object): Worker {
  const workerData = { ...data, engineFile: engineFile() };
  return isSea()
    ? new Worker(getAsset(name, 'utf8'), { eval: true, workerData })
    : new Worker(new URL(SOURCES[name], import.meta.url), { workerData });
}
