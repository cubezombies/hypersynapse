import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';

/** Calls `line` for each full line. A line over `most` bytes ends the connection. */
export function readLines(socket: Readable, most: number, line: (text: string) => void): void {
  let parts: Buffer[] = [];
  let size = 0;
  socket.on('data', (chunk: Buffer) => {
    for (let rest = chunk; rest.length && !socket.destroyed;) {
      const end = rest.indexOf(0x0a);
      const piece = end < 0 ? rest : rest.subarray(0, end);
      size += piece.length;
      if (size > most) { socket.destroy(); return; }
      parts.push(piece);
      if (end < 0) return;
      const text = Buffer.concat(parts).toString('utf8');
      [parts, size] = [[], 0];
      rest = rest.subarray(end + 1);
      if (text.trim()) line(text);
    }
  });
}

export const parse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };

/** Shows that one knows the token without saying it. */
export const proofOf = (token: string, who: 'hub' | 'client', mine: string, theirs: string) => createHmac('sha256', token).update(`${who}:${mine}:${theirs}`).digest('hex');

export function sameProof(given: unknown, right: string): boolean {
  return typeof given === 'string' && given.length === right.length && timingSafeEqual(Buffer.from(given), Buffer.from(right));
}

export const isNonce = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
