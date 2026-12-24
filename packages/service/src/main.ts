import { describe } from './store/stored.js';
import { LIMITS, ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import type { OpenVault } from './store/db.js';
import { encryptVault } from './vault/encrypt.js';
import { readKeyLine } from './rpc/keyline.js';
import { createDispatcher, type Ctx, type Handlers } from './rpc/dispatch.js';
import { serveStdio } from './rpc/server.js';
import { createCoreHandlers } from './rpc/core.js';
import { registerHandlers } from './handlers.js';
import { housekeepingIdle } from './housekeeping/flight.js';
import { openOrRepair, repairOpen, VaultGone } from './repair/repair.js';
import { runHousekeeping, HOUSEKEEPING_INTERVAL_MS } from './housekeeping/housekeeping.js';

/** After hello, how long a quiet host waits before the first housekeeping run. */
const HOUSEKEEPING_START_DELAY_MS = 3000;
const REPAIR_RETRY_MS = 10 * 60_000;

// Runtime warnings would pollute stderr, which carries only the service's own log lines.
process.removeAllListeners('warning');

const USAGE = 'usage: hypersynapse-service --vault <path> --app <appId> [--key-stdin]\n       hypersynapse-service --vault <path> --app <appId> --encrypt --key-stdin [--remove-plain-backups]\n';

interface Args { vault: string; app: string; keyStdin: boolean; encrypt: boolean; removePlainBackups: boolean }

function parseArgs(argv: string[]): Args | null {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if ((key === '--vault' || key === '--app') && i + 1 < argv.length) {
      out[key.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  const [keyStdin, encrypt, removePlainBackups] = ['--key-stdin', '--encrypt', '--remove-plain-backups'].map((f) => argv.includes(f));
  if (!out.vault || !out.app || (encrypt && !keyStdin) || (removePlainBackups && !encrypt)) return null;
  return { vault: out.vault, app: out.app, keyStdin, encrypt, removePlainBackups };
}

function log(line: string): void {
  process.stderr.write(`[hypersynapse] ${line}\n`);
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  process.stderr.write(USAGE);
  process.exit(1); // not 2: a coding tool that started this without its arguments would take that for a no
}

void start(args);

async function start(args: Args): Promise<void> {
  let opened: OpenVault;
  try {
    const key = args.keyStdin ? await readKeyLine(process.stdin) : undefined;
    if (args.encrypt) {
      const result = encryptVault(args.vault, args.app, key!, { removePlainBackups: args.removePlainBackups });
      process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
      return;
    }
    opened = await openOrRepair(args.vault, args.app, { key, now: new Date(), notice });
  } catch (error) {
    reportFatal(error);
    return;
  }
  serve(opened, args);
}

/** A line that is no answer to a call: the client stops its clocks until the repair is over. */
function notice(state: 'started' | 'finished'): Promise<void> {
  return new Promise((done) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'repair', params: { state } }) + '\n', () => done());
  });
}

/** One fatal line for the client; exit once it is flushed, with nothing else left to run. */
function reportFatal(error: unknown): void {
  const code = error instanceof VaultError ? error.code : ERROR_CODES.INTERNAL;
  const message = describe(error);
  const data = error instanceof VaultError ? error.data : undefined;
  log(`cannot open the vault: ${message}`);
  process.exitCode = 1;
  process.stdout.write(JSON.stringify({ fatal: { code, message, data } }) + '\n', () => process.exit(1));
}

function serve(vault: OpenVault, args: Args): void {
  const ctx: Ctx = { db: vault.db, readOnly: vault.readOnly, appId: args.app, formatVersion: vault.formatVersion, now: () => new Date(), vault };
  if (vault.readOnlyReason) ctx.readOnlyReason = vault.readOnlyReason;
  // A repair that did not work is not tried again for a while: every call would start one.
  let failed: { at: number; error: unknown } | null = null;
  ctx.repair = () => {
    if (failed && Date.now() - failed.at < REPAIR_RETRY_MS) return Promise.reject(failed.error);
    ctx.repairing ??= housekeepingIdle(ctx)
      .then(() => repairOpen(ctx, { now: ctx.now(), notice }))
      .catch((error) => {
        failed = { at: Date.now(), error };
        log(`the vault is damaged and was not repaired: ${describe(error)}`);
        if (error instanceof VaultGone) finish(1);
        throw error;
      })
      .finally(() => { ctx.repairing = undefined; });
    return ctx.repairing;
  };
  let closed = false;
  const finish = (code: number) => {
    if (!closed) {
      closed = true;
      try { vault.close(ctx.unsound !== undefined); } catch (error) { log(`close failed: ${describe(error)}`); }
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
  // Housekeeping starts once the first hello has been answered (start-up is never delayed), then every 24 h.
  let housekeepingStarted = false;
  let greeted = false;
  let housekeepingFallback: NodeJS.Timeout | undefined;
  const housekeep = () => {
    runHousekeeping(ctx, ctx.now())
      .then((r) => { if (!r.skipped) log(`housekeeping: archived ${r.archived}, deleted ${r.deleted}${r.warnings.length ? `, warnings: ${r.warnings.join('; ')}` : ''}`); })
      .catch((error) => log(`housekeeping failed: ${describe(error)}`));
  };
  const startHousekeeping = () => {
    if (housekeepingStarted) return;
    housekeepingStarted = true;
    clearTimeout(housekeepingFallback);
    setImmediate(housekeep);
    setInterval(housekeep, HOUSEKEEPING_INTERVAL_MS).unref();
  };

  serveStdio(process.stdin, process.stdout, dispatch, {
    lineMaxBytes: LIMITS.lineMaxBytes,
    onResponse: (req, res) => {
      if (shutdownRequested) return finish(0);
      // Housekeeping waits for the host's next call after hello, which is where a client sends its
      // settings.defaults, so the first sweep runs under the host's settings. A quiet host gets it after 3 s.
      const method = (req as { method?: string } | null)?.method;
      if (method === 'hello' && !('error' in res && res.error)) {
        greeted = true;
        housekeepingFallback ??= setTimeout(startHousekeeping, HOUSEKEEPING_START_DELAY_MS);
      } else if (greeted) {
        startHousekeeping();
      }
    }
  }).then(() => finish(0));

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish(0));
}
