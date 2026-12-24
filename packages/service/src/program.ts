import { isSea } from 'node:sea';
import { isCommand, runCommand } from '@hypersynapse/connector';
import { SERVICE_VERSION } from './rpc/core.js';

// The one program that ships: the service of a vault, or with a command, the connector for coding tools.
const command = process.argv[2];
if (isCommand(command)) {
  process.removeAllListeners('warning');
  void runCommand(command, { command: process.execPath, args: isSea() ? [] : [...process.execArgv, process.argv[1]], version: SERVICE_VERSION });
} else {
  void import('./main.js');
}
