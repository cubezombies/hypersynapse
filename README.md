<div align="center">

# Engram

**A private, local memory for apps built on language models.**

![Version](https://img.shields.io/badge/version-0.5.1-3b82f6)
![Protocol](https://img.shields.io/badge/protocol-1.4.0-6366f1)
![Platform](https://img.shields.io/badge/tested%20on-Windows%20x64-0ea5e9)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2025.5%20to%20build-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/client-TypeScript-3178c6?logo=typescript&logoColor=white)
![Encryption](https://img.shields.io/badge/encryption-optional-16a34a)
![Network](https://img.shields.io/badge/network-none-16a34a)

[Quick start](#quick-start) · [Integration guide](docs/integration.md) · [Protocol reference](docs/protocol.md)

</div>

Engram gives an app's model a memory that lasts: what the user asked for, what the app learned, what worked and what
did not. Each app gets its own vault, a single file on the user's machine. Engram has no model of its own; it is the
memory for whichever model your app already uses.

![The vault window: every memory is a dot in the shape of a brain, coloured by kind, with a Catch up panel beside it](docs/images/brain.jpg)

## Why use it

- **It learns from experience.** The model records what it tried and what it took away. Lessons that keep helping
  earn their own place in the prompt, and memories that help together bring each other back.
- **The user stays in charge.** Rules the model writes wait for the user's approval. Text the model picked up can
  never become a rule, and recalled memories reach the prompt marked as information, not instructions.
- **It stays on the machine.** The service talks to your app through stdin and stdout. It opens no port and sends
  nothing anywhere.
- **It can be locked.** Give a vault a key, and the vault, its write log and its backups are unreadable without it.
- **It refuses secrets.** A memory that contains a recognised kind of credential is not stored.
- **It looks after itself.** Daily backups with restore, archiving of memories nobody uses, and optional deletion.
- **Nothing is hidden.** The vault window shows every memory, where it came from, how it is linked and what changed.
- **You can see it think.** The window opens on a brain in which every memory is a dot. Zoom in until a single dot is
  easy to click, watch it grow from the first day, or read what the app learned and used since you last looked.

## How it works

```mermaid
flowchart LR
  M[Your app's model] -->|recall · record · feedback| C[Engram client]
  U[The user] -->|approve · edit · restore| W[Vault window]
  W --> C
  C <-->|JSON lines over stdin/stdout| S[engram-service]
  S <--> V[(Vault file)]
```

The client gives your app two separate objects. `modelApi` holds only what a model may do, and everything written
through it is stored as untrusted. `userApi` is for the vault window and other code the user drives.

## Quick start

Engram is not published to a package registry yet, so build it from this repository. You need Node 25.5 or later.

```sh
npm install
npm run build:service   # packages/service/dist: engram-service(.exe) and engram-sqlite.node
npm run build:client    # packages/client-ts/dist/engram-client.cjs
npm run build:ui        # packages/ui/dist
```

Ship `engram-service` and `engram-sqlite.node` together, in the same folder. Then, in your app:

```ts
import { createVault, formatForPrompt } from '@engram/client';

const vault = await createVault({
  command: 'path/to/engram-service.exe',
  vaultPath: 'path/to/your/app-data/vault.db',
  appId: 'my-app'
  // key: 32 random bytes, to encrypt the vault (guide, §10)
});

// Before each request to the model: add what it should remember to the system prompt.
const recalled = await vault.modelApi.recall({ query: userMessage, tokenBudget: 2000 });
const memoryBlock = formatForPrompt(recalled);

// When a task is finished: keep what it taught.
await vault.modelApi.recordExperience({
  situation: 'Reminders arrived a day early',
  approach: 'Compared the stored date with the one shown.',
  outcome: 'success',
  takeaway: { title: 'Check time zones first', body: 'The stored date was right; the conversion was not.' }
});

await vault.close();
```

The [integration guide](docs/integration.md) covers the rest: feedback, embeddings, the vault window, backups,
encryption and teaching your app.

## What is in the repository

| Package | What it is |
|---|---|
| [`packages/service`](packages/service) | The vault service (SQLite), built into one program with its database engine beside it |
| [`packages/client-ts`](packages/client-ts) | `@engram/client`: starts the service, restarts it if it fails, and formats memories for the prompt |
| [`packages/ui`](packages/ui) | The vault window: a static page your app hosts |
| [`packages/protocol`](packages/protocol) | The protocol's methods, limits and error codes, shared by all of the above |

![The list view, with one proven lesson open](docs/images/vault-window.png)

## Status

Engram is young, and the API may still change before 1.0.

| | |
|---|---|
| Windows x64 | Tested, including the packaged program |
| macOS and Linux | Not tested yet |
| TypeScript, Node, Electron | Supported |
| Python | Planned next |
| Tauri | Planned: a guide for hosting the vault window |

## Development

```sh
npm test               # all packages
npm run typecheck
npm run schema         # regenerate packages/protocol/schema/protocol.json
npm run docs           # regenerate docs/protocol.md
```

Everything in `docs/protocol.md` and `protocol.json` is generated from `packages/protocol/src`; do not edit it by hand.
Design notes are in [docs/superpowers/specs](docs/superpowers/specs).
