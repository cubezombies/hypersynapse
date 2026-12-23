export { createVault, type Vault, type ModelApi, type UserApi, type CreateVaultOptions } from './apis.js';
export { encryptVault, type EncryptVaultOptions, type EncryptVaultResult } from './encryptVault.js';
export { formatForPrompt, type RecallResult } from './formatForPrompt.js';
export type { Reflection, ReflectionOptions } from './reflection.js';
export { reflectionPrompt, readAnswer } from './reflectionPrompt.js';
export { VaultError, ERROR_CODES, PROTOCOL_VERSION } from '@hypersynapse/protocol';
