# Changelog

HyperSynapse follows [semantic versioning](https://semver.org). Before 1.0 a minor version may change the API. Vaults made by
any version since 0.1.0 open in every later one.

## 0.9.0 (2026-12-23)

- A damaged vault repairs itself. The service notices damage when the vault opens, when a call meets it, and in a full check once
  a day. It builds a new vault from what can still be read and from the newest good backup, and keeps the damaged file. The
  user sees what was kept and what was lost in Catch up. [The guide](docs/integration.md#damage-and-repair) has the details.
- `userApi.healthStatus`, `checkHealth` and `dismissRepair`, and `onRepair` (`on_repair` in Python).
- Each new backup is checked, and the list of backups says so.
- [A torture test](docs/stability.md) and its results.
- An app that was killed in the instant it opened a vault no longer finds the vault "open in another process" for the next five
  seconds.
- Vault format 5. A vault opened by this version opens read-only in 0.8.0. A copy from before the change is kept beside it.
- Protocol 1.6.0.

## 0.8.0 (2026-12-22)

- The project is now called HyperSynapse. It was Engram until 0.7.0. The names an app uses changed with it: the program is
  `hypersynapse-service` with `hypersynapse-sqlite.node` beside it, and the TypeScript client is `@hypersynapse/client`.
  Vaults, backups and keys are untouched, and exports made by earlier versions still import.
- On Linux and macOS, an encrypted vault cut down to a few bytes is reported as damaged. Before, a new vault was started over
  it.
- A Python client, `hypersynapse-client`, with the same behaviour as the TypeScript one, `AsyncVault` for asyncio, and a sample
  app.
- An example of the vault window in a Tauri app, and guide sections on Tauri and on several vaults in one app.
- Release files with checksums: the service with the vault window, and a package for each client.
- Third-party notices.
- `reflection.stop()` called twice now waits both times.

## 0.7.0 (2026-12-22)

- Reflection: while the user is away, the app's own model goes over the vault and looks for lessons, duplicates and
  contradictions. It is limited per day, stops when the user is back, and every result can be undone in Catch up.
- Prompt text for a memory of nothing but line breaks no longer takes seconds.
- Released under the Apache License 2.0.
- Protocol 1.5.0.

## 0.6.0 (2026-12-22)

- The vault window opens on the brain, where every memory is a dot, with a Catch up panel beside it.
- Protocol 1.4.0.

## 0.5.1 (2026-12-22)

- The graph view works in a real browser again.

## 0.5.0 (2026-12-22)

- Encrypted vaults: an optional key for the vault, its write log and its backups, and `encryptVault` for existing ones.
- The service now needs `hypersynapse-sqlite.node` beside it.

## 0.4.0 (2026-12-22)

- Learning memory: experiences, lessons that earn their place in the prompt, and memories that bring each other back.

## 0.3.0 (2026-12-22)

- Settings, archiving of unused memories, optional deletion, daily backups with restore, and consolidation.

## 0.2.0 (2026-12-22)

- Fixes from an independent review of what a model may do, the protection of rules, and very large requests.

## 0.1.0 (2026-12-11)

- The first version: the service, the TypeScript client and the vault window.
