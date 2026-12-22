export const ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  SECRET_DETECTED: 1001,
  UNTRUSTED_RULE: 1002,
  NOT_FOUND: 1003,
  VAULT_IN_USE: 1004,
  VAULT_READ_ONLY: 1005,
  PROTOCOL_MISMATCH: 1006,
  IMPORT_INVALID: 1007,
  REQUEST_TOO_LARGE: 1008,
  NOT_ALLOWED: 1009,
  NOT_A_VAULT: 1010,
  /** The vault is encrypted and no key was given (or the file is not a vault at all). */
  KEY_REQUIRED: 1011,
  /** The key does not open the vault: wrong key, or a damaged file. */
  KEY_WRONG: 1012,
  /** A key was given for a vault that is not encrypted. */
  NOT_ENCRYPTED: 1013
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class VaultError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}
