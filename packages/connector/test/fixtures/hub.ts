import { join, resolve } from 'node:path';
import { startHub } from '../../src/hub.js';

const main = join(resolve(import.meta.dirname, '..', '..', '..', '..'), 'packages', 'service', 'src', 'main.ts');
const hub = await startHub({ home: process.argv[2], command: process.execPath, args: ['--import', 'tsx', main] });
if (!hub) process.exit(0);
setTimeout(() => process.exit(3), 120_000).unref(); // never outlive a test run
await hub.closed;
process.exit(0);
