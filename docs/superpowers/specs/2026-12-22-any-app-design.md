# Ready for any app: encryption, Python client, hosting anywhere — design

Status: approved 2026-12-22. Project 3 of the HyperSynapse roadmap. Builds on v0.4.0.

## 1. Why

HyperSynapse is the memory, and the place to grow, for whatever model an app has. Today only a Node or Electron app
can plug in easily, and the vault is a readable file. This project lets any app use HyperSynapse, including one
written in Python or hosted in Tauri, and one whose memories must stay private.

## 2. Scope

**Goals**
1. An app can supply a key, and its vault, write log and backups are unreadable without it.
2. A Python client that does everything the TypeScript client does.
3. Clear support for several vaults in one app (one per user, character or workspace).
4. The vault window can be hosted outside Electron, with a working example.

**Non-goals**
- Building anything into Kindred, VYRAXIS or another app. Each app connects in its own session.
- Handling passwords, or recovering a lost key: HyperSynapse takes a finished key and never stores it.
- Changing a key in place (§5.1 says why an app does not need it).
- Publishing packages or the repository (project 4).

**This has failed if**
- A key, or any memory text, appears in a log, an error, a command line, an environment variable or a stray file.
- An existing vault without a key behaves differently or needs action from its app.
- The two clients drift apart, above all in how a prompt is built.
- Recall misses its 100 ms limit at 50,000 memories, with or without a key.

## 3. What was tested first

Spike in `<scratch>\hypersynapse-enc-spike`, with `better-sqlite3-multiple-ciphers` 13.2.0 (MIT, prebuilt for
Windows, macOS and Linux) on Node 26.3:

| Check | Result |
|---|---|
| Text readable in vault, write log or backup | no |
| Wrong key or no key | refused |
| Search over 50,000 rows | 0.19 ms encrypted, 0.15 ms plain today |
| Writing and indexing 50,000 rows | 251 ms encrypted, 148 ms plain today |
| Opens a vault made by today's engine | yes |
| Inside the packaged single program, and on its background thread | yes |
| Several v0.4.0 vaults open at once for one app | works today: separate memories, 30–37 MB each |

## 4. Approaches

**Encryption**
- **A. An encrypted database engine (picked by the owner, subject to the test above):** covers search, write log
  and backups. Costs a native dependency.
- B. Encrypt each memory's text: search stops working, or its index leaks the words.
- C. Leave it out: apps with private data cannot use HyperSynapse.

**One engine or two** *(my call)*: the new engine opens every vault, keyed or not. Two engines would mean two
code paths to test for every feature.

**Python client** *(my call)*: a real client over the same stdin/stdout protocol, using only the standard
library. Wrapping the Node client would force Node on every Python app.

## 5. Design

### 5.1 Encryption

- `createVault({ ..., key })`: 32 bytes, as a `Uint8Array` or 64 hex characters. Without `key`, all is as today.
- **Passing the key:** the client starts the service with `--key-stdin` and sends the key as the first line of
  standard input. It is never an argument or environment variable, which other programs can read. The client
  keeps it in memory so it can restart the service.
- **Where a key comes from** is the app's business. The guide recommends a random key, itself locked with the
  user's password: changing the password then never touches the vault, and old backups stay readable.
- **Refusals**, each with its own error code: a locked vault opened without a key (`KEY_REQUIRED`), the wrong key
  or a damaged file (`KEY_WRONG`; the two cannot be told apart), and a key given for a vault that is not
  encrypted (`NOT_ENCRYPTED`). Nothing is changed in any of these cases.
- **Backups** use the vault's key, including the ones made before a restore or a format upgrade.
- **Encrypting an existing vault:** `encryptVault({ command, vaultPath, appId, key })`, run while the vault is
  closed. It writes an encrypted copy, checks it row for row, and only then replaces the original. A failure at
  any point leaves the original in place. It reports the older unencrypted backups it found and removes them only
  if the app passes `removePlainBackups: true`, so the user can be asked first.
- **JSON export** stays readable text, because that is its purpose. The guide tells apps to say so before they
  export an encrypted vault (the vault window itself has no export button). *(Corrected while planning.)*
- `hello` reports `encrypted`, and the vault window's Settings show it.
- A lost key means a lost vault. The guide says this plainly.

### 5.2 The engine swap

- One small module, `store/sqlite.ts`, is the only file that imports the engine. Everything else uses its types.
  Four places open a database today.
- The native file ships **beside** the program as `hypersynapse-sqlite.node`. It is not unpacked at run time: loading
  code from a folder other programs can write to is a risk. If it is missing, the service says so and stops.
- An app that bundles HyperSynapse must now copy two files instead of one.

### 5.3 Python client

- `packages/client-py`, import name `hypersynapse_client`, Python 3.10 or later, no dependencies.
- `create_vault(...)` gives `vault.model_api` and `vault.user_api`, with the same split and the same guarantee:
  the model side cannot reach a user method and is always stored as untrusted.
- Safe to call from several threads. `AsyncVault` offers the same methods for async apps.
- Same behaviour as the TypeScript client: `hello`, host defaults, timeouts, up to 3 restarts a minute, clean
  shutdown, no console window on Windows, and no service left running if the app dies.
- `format_for_prompt` produces **exactly** the same text. Both clients are tested against one shared set of
  examples, including hostile ones. A test also compares both clients' methods with the protocol, so a method
  added to one cannot be forgotten in the other.

### 5.4 Several vaults in one app

Works today, so this is a guide section and a test: one file per user or character, one client each, opened when
needed and closed when idle, all with the same `appId`. Copying a memory between vaults is up to the app.

### 5.5 The vault window outside Electron

- The window already needs only `window.vaultCall(method, params)`. The guide gains a Tauri section: a command
  that forwards to the app's HyperSynapse client, given to the vault window and no other.
- The window adds no new remote access and opens no port.

### 5.6 Sample app

`examples/python-notes`: a small command-line app in the repository. It opens an encrypted vault, records an
experience, sends feedback until the lesson is proven, and prints the prompt. It runs as a test, so it stays
correct. This stands in for a real second app.

## 6. Testing

- Every existing service test runs on the new engine; the main suites also run with a key.
- A leak test writes a marker memory, then searches every file in the vault's folder, the log and the errors for
  the marker and the key.
- Vaults written by v0.1.0 to v0.4.0 open and upgrade.
- `encryptVault` is interrupted at each step, and the original must survive.
- The 50,000-memory limits hold with a key.
- The packaged program is tested, not only the source. Its version is checked at release: the packaged file
  stayed at v0.1.0 through two releases without anyone noticing.

## 7. Order

Three plans, each releasable: **3a** engine and encryption, **3b** Python client and sample, **3c** hosting and
multi-vault guide.
