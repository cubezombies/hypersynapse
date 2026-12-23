import { spawn } from 'node:child_process';
import { ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import { keyHex, type VaultProcessOptions } from './process.js';

export interface EncryptVaultOptions extends Pick<VaultProcessOptions, 'command' | 'args' | 'vaultPath' | 'appId' | 'onLog'> {
  /** 32 bytes, or 64 hex characters. A lost key cannot be recovered. */
  key: Uint8Array | string;
  /** Also delete this vault's older unencrypted backups. Ask the user first; without it they are only listed. */
  removePlainBackups?: boolean;
}

export interface EncryptVaultResult {
  encrypted: true;
  /** Older copies of the vault that anyone can still read, as full paths, including those just removed. */
  plainBackups: string[];
  removed: string[];
}

/**
 * Encrypt an existing vault. It must be closed. The service encrypts and checks a copy, and replaces the vault
 * with it last, so a failure it reports leaves the vault as it was. If it stops without an answer the vault may
 * already be encrypted: keep the key and call again.
 */
export function encryptVault(options: EncryptVaultOptions): Promise<EncryptVaultResult> {
  return new Promise((resolve, reject) => {
    const { command, args = [], vaultPath, appId, onLog } = options;
    const key = keyHex(options.key);
    if (key === undefined) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'encryptVault needs a key');
    const child = spawn(command, [...args, '--vault', vaultPath, '--app', appId, '--encrypt', '--key-stdin', ...(options.removePlainBackups ? ['--remove-plain-backups'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { for (const line of d.split('\n')) if (line) onLog?.(line); });
    child.stdin.on('error', () => { /* the exit handler reports it */ });
    child.on('error', (error) => reject(new VaultError(ERROR_CODES.INTERNAL, `the service could not be started: ${error.message}`, { reason: 'spawn failed' })));
    child.on('close', (code) => {
      for (const line of out.split('\n')) {
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.fatal) return reject(new VaultError(msg.fatal.code ?? ERROR_CODES.INTERNAL, msg.fatal.message ?? 'the vault could not be encrypted'));
        if (msg?.encrypted === true) return resolve(msg as EncryptVaultResult);
      }
      reject(code === 0
        ? new VaultError(ERROR_CODES.INTERNAL, 'this HyperSynapse service cannot encrypt a vault; update it', { reason: 'no encryption' })
        : new VaultError(ERROR_CODES.INTERNAL, 'the service stopped without an answer, so the vault may already be encrypted: keep the key and call encryptVault again', { reason: 'service exited', code }));
    });
    child.stdin.end(`${JSON.stringify({ key })}\n`);
  });
}
