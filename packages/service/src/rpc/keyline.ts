import type { Readable } from 'node:stream';
import { ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import type { Key } from '../store/sqlite.js';

const MAX_BYTES = 1024;
export const KEY_WAIT_MS = 10_000;

/**
 * The vault's key from the first line of the input, `{"key":"<64 hex characters>"}`. Standard input is private to
 * the host and the service; arguments and environment variables are not. What follows the line stays in the stream
 * for the request reader. An error never repeats what was sent.
 */
export function readKeyLine(input: Readable, waitMs = KEY_WAIT_MS): Promise<Key> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const stop = () => {
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', fail);
      input.off('error', fail);
      input.pause();
    };
    const fail = () => {
      stop();
      reject(new VaultError(ERROR_CODES.KEY_REQUIRED, 'no usable key arrived: the first line of standard input must be {"key":"<64 hex characters>"}'));
    };
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const nl = got.indexOf(0x0a);
      if (nl < 0) { if (got.length > MAX_BYTES) fail(); return; }
      let key: unknown;
      try { key = (JSON.parse(got.subarray(0, nl).toString('utf8')) as { key?: unknown } | null)?.key; } catch { /* reported below */ }
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/i.test(key)) return fail();
      stop();
      if (nl + 1 < got.length) input.unshift(got.subarray(nl + 1));
      resolve(key.toLowerCase());
    };
    const timer = setTimeout(fail, waitMs);
    input.on('data', onData);
    input.on('end', fail);
    input.on('error', fail);
  });
}
