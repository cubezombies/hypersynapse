# @hypersynapse/client

The TypeScript client for [HyperSynapse](https://github.com/cubezombies/hypersynapse), a private, local memory for apps built on
language models. It starts the HyperSynapse service, restarts it if it fails, and formats memories for the prompt. It runs in
Node 22 or later and in Electron's main process. The service itself is a separate download.

```ts
import { createVault, formatForPrompt } from '@hypersynapse/client';

const vault = await createVault({ command: 'path/to/hypersynapse-service.exe', vaultPath: 'path/to/vault.db', appId: 'my-app' });
const recalled = await vault.modelApi.recall({ query: userMessage, tokenBudget: 2000 });
const memoryBlock = formatForPrompt(recalled);
```

The [guide](https://github.com/cubezombies/hypersynapse/blob/main/docs/integration.md) covers the rest.
