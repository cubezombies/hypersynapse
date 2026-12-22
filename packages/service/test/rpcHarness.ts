import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { openVault, type OpenVault } from '../src/store/db.js';
import { createDispatcher, type Ctx, type Handlers } from '../src/rpc/dispatch.js';
import { serveStdio } from '../src/rpc/server.js';
import { createCoreHandlers } from '../src/rpc/core.js';
import { freshDir, TEST_KEY } from './helpers.js';

export interface Harness {
  input: PassThrough;
  vault: OpenVault;
  ctx: Ctx;
  call(method: string, params: unknown): Promise<any>;
  callErr(method: string, params: unknown): Promise<any>;
  send(obj: unknown): void;
  nextResponse(): Promise<any>;
  responses: any[];
  close(): void;
}

/** A vault, a dispatcher over the given handlers, and stdio streams held in memory. */
export function harness(extra: Handlers = {}, opts: { readOnly?: boolean; lineMaxBytes?: number } = {}): Harness {
  const vault = openVault(join(freshDir('rpc'), 'vault.db'), 'test', { key: TEST_KEY });
  const ctx: Ctx = { db: vault.db, readOnly: opts.readOnly ?? vault.readOnly, appId: 'test', formatVersion: vault.formatVersion, now: () => new Date(), vault };
  const dispatch = createDispatcher({ ...createCoreHandlers({ requestShutdown: () => {} }), ...extra }, ctx);
  const input = new PassThrough();
  const output = new PassThrough();
  serveStdio(input, output, dispatch, { lineMaxBytes: opts.lineMaxBytes ?? 1048576 });

  const responses: any[] = [];
  const waiters: Array<(r: any) => void> = [];
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const res = JSON.parse(line);
      responses.push(res);
      const w = waiters.shift();
      if (w) w(res);
    }
  });

  let id = 0;
  const byId = (want: number) => new Promise<any>((resolve) => {
    const check = () => {
      const found = responses.find((r) => r.id === want);
      if (found) return resolve(found);
      setTimeout(check, 2);
    };
    check();
  });
  const send = (obj: unknown) => { input.write(JSON.stringify(obj) + '\n'); };
  const raw = async (method: string, params: unknown) => {
    id += 1;
    const mine = id;
    send({ jsonrpc: '2.0', id: mine, method, params });
    return byId(mine);
  };

  return {
    input, vault, ctx, responses, send,
    call: async (m, p) => { const r = await raw(m, p); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r.result; },
    callErr: async (m, p) => { const r = await raw(m, p); if (!r.error) throw new Error(`expected an error from ${m}`); return r.error; },
    nextResponse: () => new Promise((resolve) => {
      const seen = responses.length;
      const check = () => (responses.length > seen ? resolve(responses[seen]) : setTimeout(check, 2));
      check();
    }),
    close: () => { input.end(); vault.close(); }
  };
}
