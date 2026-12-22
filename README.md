# Engram

A local, per-app long-term memory for LLM-powered apps. Each host app gets one SQLite vault, served by a
small standalone process over JSON-RPC on stdin/stdout. Nothing opens a socket and nothing leaves the machine.

- **Typed memories:** rules, preferences, knowledge, skills, episodes, lessons, goals, entities and sources,
  joined by typed links.
- **Safe by default:** model-written rules wait for user approval, untrusted content can never become a rule,
  credentials are refused, and recalled memories are framed as information, not instructions.
- **Learning from experience:** the app's model records what it tried and what it learned; lessons that keep
  helping earn their own section in the prompt, and memories that help together bring each other back.
- **Hybrid recall:** full-text plus optional vectors supplied by the host, fitted to a token budget, with active
  rules always included.
- **Inspectable:** revisions, a content-free event log, graph and timeline queries for the vault UI, and JSON
  export and import.
- **Self-maintaining:** daily backups with restore, archiving of unused episodes and sources, opt-in deletion of
  what the policy archived, and host-driven consolidation into lessons. Settings live in the vault.

## Packages

| Package | What it is |
|---|---|
| `packages/protocol` | Versions, enums, error codes and zod schemas: the single source of truth. Emits `schema/protocol.json`. |
| `packages/service` | The vault service (`node:sqlite`), built into one executable with `npm run build:service`. |
| `packages/client-ts` | `@engram/client`: spawns and supervises the service, exposes `modelApi` / `userApi` and `formatForPrompt`. |
| `packages/ui` | The browsable graph and timeline UI (static bundle). |

## Development

Requires Node ≥ 25.5 (the single-executable build uses `--build-sea`; developed on 26).

```sh
npm install
npm test               # all packages
npm run typecheck
npm run schema         # regenerate packages/protocol/schema/protocol.json
npm run docs           # regenerate docs/protocol.md
npm run build:service  # packages/service/dist/engram-service(.exe)
```

Docs: [integration guide](docs/integration.md) · [protocol reference](docs/protocol.md) ·
[design](docs/superpowers/specs/2026-12-09-engram-design.md)
