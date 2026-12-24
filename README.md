<div align="center">

# HyperSynapse

**A private, local memory for your coding tools, and for apps built on language models.**

![Version](https://img.shields.io/badge/version-0.11.0-3b82f6)
![Protocol](https://img.shields.io/badge/protocol-1.8.0-6366f1)
![Platform](https://img.shields.io/badge/tested%20on-Windows%20x64-0ea5e9)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2025.5%20to%20build-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/client-TypeScript-3178c6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/client-Python%20%E2%89%A5%203.10-3776ab?logo=python&logoColor=white)
![Encryption](https://img.shields.io/badge/encryption-optional-16a34a)
![Network](https://img.shields.io/badge/network-none-16a34a)
![Licence](https://img.shields.io/badge/licence-Apache%202.0-3b82f6)

[For your coding tools](docs/coding-tools.md) · [Quick start for apps](#quick-start) · [Integration guide](docs/integration.md) · [Protocol reference](docs/protocol.md) · [Stability tests](docs/stability.md)

</div>

Language models forget everything between conversations. HyperSynapse lets your app's model remember what the user asked for,
what it learned along the way, and which approaches worked or failed. Each app gets its own vault, which is a single
file on the user's machine. HyperSynapse doesn't include a model, so you keep using whichever one your app already has.

![The vault window: every memory is a dot in the shape of a brain, coloured by kind, with a Catch up panel beside it that shows what reflection found](docs/images/hypersynapse-brain.jpg)

## For your coding tools

Claude Code, opencode and Grok Build can share one memory on your computer. It finds what fits each request and puts it beside
it, notices by itself when a command fails, and remembers what worked in the end. Each project has its own vault, and a second one holds what
you want known everywhere.

Download the program for your system from the [releases](https://github.com/cubezombies/hypersynapse/releases), put its folder where it can stay, and run

```sh
./hypersynapse-service setup claude-code   # or: opencode, grok
```

It says what it will change, and asks first. [The guide](docs/coding-tools.md) has the rest.

## What it does

After a task, the model can record what it tried and what it took away from it. Lessons that keep helping earn a
place of their own in the prompt. Memories that turn out to be useful together also start to bring each other back.

While the user is away, your app can let its model go over what is already in the vault. It might find the lesson behind
three similar failures, or notice that two memories disagree. It does this a few times a day at most, and when the user
comes back it stops. Catch up shows each result with the reason for it and a button to undo it.

You can also see whether a lesson helps. HyperSynapse counts how often that kind of task went wrong before the lesson and how often since,
and says "too early to say" until there is enough to compare. A lesson that doesn't seem to help loses its place in the prompt.

![A lesson with its count: trouble in 3 of 4 tasks before it, and in 1 of 11 since](docs/images/hypersynapse-lesson.png)

When the user asks "why did you say that?", your app can open the vault window at that answer. It shows which memories the
model was given, and each has a button to say it's wrong. What was learned from a wrong memory is held back until
the user has looked at it.

The user has the last word. If the model writes a rule, it waits until the user approves it, and text the model picked
up somewhere can never become a rule. Recalled memories go into the prompt marked as information, so the model
shouldn't read them as instructions.

The service talks to your app over stdin and stdout. It opens no port and sends nothing over the network. You can also
give a vault a key, and then the vault, its write log and its backups can't be read without it. If a memory contains a
kind of credential HyperSynapse recognises, it isn't stored at all.

HyperSynapse checks the whole vault every day. If the file was damaged, it repairs itself from what can still be read and from
the newest backup, keeps the damaged file, and tells the user what was kept and what was lost. [The stability
tests](docs/stability.md) show how well that works.

HyperSynapse makes a backup every day and can restore from any of them. Memories nobody uses get archived, and you can choose
to have them deleted later.

Your users can look through all of this in the vault window. It opens on a brain where every memory is a dot, and you
can zoom in until a single dot is easy to click. You can replay how it grew from the first day, or catch up on what the
app learned and used since you last looked. Each memory shows where it came from, what it's linked to and how it has
changed.

![The list view, with one proven lesson open](docs/images/hypersynapse-list.png)

## How it works

```mermaid
flowchart LR
  M[Your app's model] -->|recall · record · feedback| C[HyperSynapse client]
  U[The user] -->|approve · edit · restore| W[Vault window]
  W --> C
  C <-->|JSON lines over stdin/stdout| S[hypersynapse-service]
  S <--> V[(Vault file)]
```

The client gives your app two objects. `modelApi` only has the things a model is allowed to do, and whatever it writes is
stored as untrusted. `userApi` is for the vault window and any other code the user controls directly.

## Quick start

HyperSynapse isn't on a package registry yet. The [releases](https://github.com/cubezombies/hypersynapse/releases) have the service
with the vault window, and a package for each client. The programs aren't code-signed, so Windows may show a
warning the first time one runs. Compare your download with `SHA256SUMS.txt` first (`Get-FileHash` in PowerShell).

To build it yourself, you need Node 25.5 or later:

```sh
npm install
npm run build:service   # packages/service/dist: hypersynapse-service(.exe) and hypersynapse-sqlite.node
npm run build:client    # packages/client-ts/dist/hypersynapse-client.cjs
npm run build:ui        # packages/ui/dist
```

Keep `hypersynapse-service` and `hypersynapse-sqlite.node` in the same folder when you ship them. Then, in your app (this is TypeScript;
the same in Python is [below](#in-python)):

```ts
import { createVault, formatForPrompt } from '@hypersynapse/client';

const vault = await createVault({
  command: 'path/to/hypersynapse-service.exe',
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

### In Python

```sh
pip install ./packages/client-py
```

```python
from hypersynapse_client import create_vault, format_for_prompt

with create_vault(command="path/to/hypersynapse-service.exe", vault_path="path/to/your/app-data/vault.db", app_id="my-app") as vault:
    recalled = vault.model_api.recall(query=user_message, tokenBudget=2000)
    memory_block = format_for_prompt(recalled)
```

There is an `AsyncVault` for asyncio too. [python-notes](examples/python-notes) is a small app you can run.

The [integration guide](docs/integration.md) covers feedback, reflection, embeddings, hosting the vault window, backups, encryption
and how to teach your app's model to use its memory.

## What is in the repository

| Package | What it is |
|---|---|
| [`packages/service`](packages/service) | The vault service (SQLite), built into one program with its database engine beside it |
| [`packages/client-ts`](packages/client-ts) | `@hypersynapse/client`: starts the service, restarts it if it fails, and formats memories for the prompt |
| [`packages/client-py`](packages/client-py) | `hypersynapse-client`: the same for Python, without dependencies |
| [`packages/connector`](packages/connector) | Connects coding tools to one shared memory. Part of the same program |
| [`packages/ui`](packages/ui) | The vault window: a static page your app hosts |
| [`packages/protocol`](packages/protocol) | The protocol's methods, limits and error codes, shared by all of the above |
| [`examples/tauri-window`](examples/tauri-window) | The vault window in a small Tauri app |
| [`examples/python-notes`](examples/python-notes) | A notes app with an encrypted vault, in one Python file |

## Status

HyperSynapse is still young, so expect the API to change before 1.0.

| | |
|---|---|
| Windows x64 | Tested, including the packaged program |
| Linux x64 | Tested in a container, and built automatically. If you use it, please open an issue and say how it went |
| macOS, Apple chip | Built and tested automatically only. Nobody has used it yet |
| Claude Code, opencode 2 | Tested with the real programs |
| Grok Build | Made from its documentation, not yet tried with the real program |
| TypeScript, Node, Electron | Supported |
| Python 3.10 and later | Supported |
| Tauri | The vault window works, with an example. There is no full Rust client yet |

## Development

```sh
npm test               # the TypeScript packages
npm run test:py        # the Python client
npm run test:all       # both
npm run typecheck
npm run schema         # regenerate packages/protocol/schema/protocol.json
npm run docs           # regenerate docs/protocol.md
```

`docs/protocol.md` and `protocol.json` are generated from `packages/protocol/src`, so change the source and not those
files. [CONTRIBUTING.md](CONTRIBUTING.md) says how to send a change, and [CHANGELOG.md](CHANGELOG.md) what each version
brought. The design notes are in [docs/superpowers/specs](docs/superpowers/specs).

## Licence

HyperSynapse is released under the [Apache License 2.0](LICENSE). The programs contain the work of others, listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). To report a security problem, see [SECURITY.md](SECURITY.md).
