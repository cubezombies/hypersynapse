import type { Readable, Writable } from 'node:stream';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { errorResponse, type JsonRpcResponse } from './dispatch.js';

export interface ServeOptions {
  lineMaxBytes: number;
  /** Called once a response has been written in full. */
  onResponse?: (req: unknown, res: JsonRpcResponse) => void;
}

/**
 * Serve newline-delimited JSON-RPC over a pair of streams. Requests are handled concurrently; each response
 * is written whole, on one line, carrying its request id. Resolves when the input ends and every pending
 * request has been answered.
 */
export function serveStdio(
  input: Readable,
  output: Writable,
  dispatch: (req: unknown) => Promise<JsonRpcResponse>,
  options: ServeOptions
): Promise<void> {
  const pending = new Set<Promise<void>>();
  let parts: Buffer[] = [];
  let size = 0;
  let discarding = false;

  const write = (req: unknown, res: JsonRpcResponse) =>
    new Promise<void>((resolve) => {
      output.write(JSON.stringify(res) + '\n', () => {
        options.onResponse?.(req, res);
        resolve();
      });
    });

  const track = (p: Promise<void>) => {
    pending.add(p);
    p.finally(() => pending.delete(p));
  };

  const handleLine = (bytes: Buffer) => {
    const text = bytes.toString('utf8').trim();
    if (!text) return;
    let req: unknown;
    try {
      req = JSON.parse(text);
    } catch {
      track(write(null, errorResponse(null, ERROR_CODES.PARSE_ERROR, 'parse error')));
      return;
    }
    track(dispatch(req).then((res) => write(req, res)));
  };

  // The id sits near the start of a request line; recover it so the caller hears back instead of timing out.
  const idFrom = (head: Buffer): string | number | null => {
    const m = /"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.){0,128}")/.exec(head.toString('utf8'));
    if (!m) return null;
    try { return JSON.parse(m[1]) as string | number; } catch { return null; }
  };

  const tooLarge = (head: Buffer) => {
    const id = idFrom(head);
    track(write(null, errorResponse(id, ERROR_CODES.REQUEST_TOO_LARGE, `request line exceeds ${options.lineMaxBytes} bytes`)));
  };

  return new Promise<void>((resolve) => {
    input.on('data', (chunk: Buffer | string) => {
      let buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      while (buf.length > 0) {
        const nl = buf.indexOf(0x0a);
        const piece = nl >= 0 ? buf.subarray(0, nl) : buf;
        if (!discarding) {
          if (size + piece.length > options.lineMaxBytes) {
            discarding = true;
            const head = Buffer.concat([...parts, piece.subarray(0, 512)]).subarray(0, 512);
            parts = [];
            size = 0;
            tooLarge(head);
          } else {
            parts.push(piece);
            size += piece.length;
          }
        }
        if (nl < 0) break;
        if (!discarding) handleLine(Buffer.concat(parts));
        parts = [];
        size = 0;
        discarding = false;
        buf = buf.subarray(nl + 1);
      }
    });
    input.on('end', async () => {
      if (!discarding && size > 0) handleLine(Buffer.concat(parts));
      while (pending.size > 0) await Promise.allSettled([...pending]);
      resolve();
    });
    // Reading a key line leaves the input paused, and a listener alone does not start a paused stream again.
    input.resume();
  });
}
