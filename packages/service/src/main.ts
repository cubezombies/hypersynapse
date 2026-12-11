import { LIMITS, ERROR_CODES, VaultError } from '@memory-vault/protocol';
import { openVault } from './store/db.js';
import { createDispatcher, type Ctx, type Handlers } from './rpc/dispatch.js';
import { serveStdio } from './rpc/server.js';
import { createCoreHandlers } from './rpc/core.js';
import { registerHandlers } from './handlers.js';

// node:sqlite is experimental in some Node versions; its warning would pollute stderr.
process.removeAllListeners('warning');

const USAGE = 'usage: memory-vault-service --vault <path> --app <appId>\n';

function parseArgs(argv: string[]): { vault: string; app: string } | null {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if ((key === '--vault' || key === '--app') && i + 1 < argv.length) {
      out[key.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out.vault && out.app ? { vault: out.vault, app: out.app } : null;
}

function log(line: string): void {
  process.stderr.write(`[memory-vault] ${line}\n`);
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  process.stderr.write(USAGE);
  process.exit(2);
}

let vault: ReturnType<typeof openVault>;
try {
  vault = openVault(args.vault, args.app);
} catch (error) {
  const code = error instanceof VaultError ? error.code : ERROR_CODES.INTERNAL;
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify({ fatal: { code, message } }) + '\n', () => process.exit(1));
  throw new Error('unreachable'); // keeps the type checker sure vault is assigned
}

const ctx: Ctx = { db: vault.db, readOnly: vault.readOnly, appId: args.app, formatVersion: vault.formatVersion, now: () => new Date() };
let closed = false;
const finish = (code: number) => {
  if (!closed) {
    closed = true;
    try { vault.close(); } catch (error) { log(`close failed: ${(error as Error).message}`); }
  }
  process.exit(code);
};

let shutdownRequested = false;
const handlers: Handlers = {
  ...createCoreHandlers({ requestShutdown: () => { shutdownRequested = true; } }),
  ...registerHandlers()
};
const dispatch = createDispatcher(handlers, ctx);

log(`vault open: app=${args.app} format=${vault.formatVersion}${vault.readOnly ? ' (read-only)' : ''}`);
serveStdio(process.stdin, process.stdout, dispatch, {
  lineMaxBytes: LIMITS.lineMaxBytes,
  onResponse: () => { if (shutdownRequested) finish(0); }
}).then(() => finish(0));

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish(0));
