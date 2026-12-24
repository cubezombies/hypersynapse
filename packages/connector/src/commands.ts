import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homeFolder } from './home.js';
import { startHub } from './hub.js';
import { connectHub, type HubClient } from './hubClient.js';
import { serveMcp } from './mcp.js';

/** How this program is started again: as a hub, or as the service of a vault. */
export interface Self { command: string; args: string[]; version: string }

const log = (line: string) => { process.stderr.write(`${line}\n`); };

/** Starts a hub that outlives the window that needed it first. It ends by itself when nobody uses it. */
export function launchHub(self: Self, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 }); // also its working folder, so that it holds no project folder in use
  const child = spawn(self.command, [...self.args, 'hub'], { cwd: home, env: { ...process.env, HYPERSYNAPSE_HOME: home }, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* whoever waits for the hub says that there is none */ });
  child.unref();
}

const COMMANDS: Record<string, (self: Self, home: string) => Promise<void>> = {
  /** One tool window's connector: Model Context Protocol on the standard streams. */
  async connect(self, home) {
    let hub: Promise<HubClient> | undefined;
    const get = () => {
      hub ??= connectHub({ home, launch: () => launchHub(self, home) });
      hub.catch(() => { hub = undefined; }); // the next call tries again
      return hub;
    };
    await serveMcp({ input: process.stdin, output: process.stdout, folder: process.env.CLAUDE_PROJECT_DIR || process.cwd(), hub: get, version: self.version });
  },
  /** Owns the vaults of all windows. Started by them. */
  async hub(self, home) {
    const hub = await startHub({ home, command: self.command, args: self.args, idleMs: Number(process.env.HYPERSYNAPSE_HUB_IDLE_MS) || undefined, onLog: log });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void hub?.close());
    await hub?.closed;
  }
};

export const isCommand = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(COMMANDS, name);

export async function runCommand(name: string, self: Self): Promise<never> {
  try {
    await COMMANDS[name](self, homeFolder());
    process.exit(0);
  } catch (error) {
    log(`hypersynapse ${name}: ${(error as Error).message}`);
    process.exit(1);
  }
}
