---
type: object
cluster: providers
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/providers.ts
---

# Provider

How crew runs one member: a registry entry that knows the binary and how to turn a prompt + member settings into an `Invocation` (cmd, args, stdin, shell). crew calls no model API — it drives CLIs already installed and signed in, so it spends your subscriptions, not resold tokens.

## Why this shape

Each agent CLI has its own print-mode and permission flags, so the mapping is data, kept in one list, last entry the escape hatch: `custom` runs any shell line with `{prompt}` substituted, which is also how tests exercise the whole loop without a real agent (`test/run.test.ts:12`).

## Shape

- `PROVIDERS`: `claude` (`-p`, `--permission-mode acceptEdits` | `--dangerously-skip-permissions`), `agy` (`--print`, `--mode`), `codex` (experimental), `ollama` (prompt on stdin, model default `qwen3:4b`), `custom` (`command`, shell) — `src/providers.ts:30`.
- `permission`: `edits` (default) writes files but runs no commands; `full` may also run them — decided per member in `crew.json`, consumed at `src/invoke.ts:26`.
- `which` walks `PATH` (`src/providers.ts:105`); `describe` powers `crew doctor` (`src/providers.ts:138`).
- The process is spawned in the member's repo cwd with `CREW_MEMBER`/`CREW_PROVIDER` in its env — `src/invoke.ts:33`.

Citations: `src/providers.ts:21`, `src/providers.ts:30`, `src/providers.ts:101`

## Connected to

- **owned-by:** a [member](../board/member.md) config names one by `id`.
- **joins:** `src/invoke.ts` builds the child from it; `crew init` drafts a team from the installed ones (`src/cli.ts:69`).
- **looks-like-but-is-not:** the Electron "desktop" is not a provider — it is a window over the UI server.

## If you change this

- **Hits:** `crew doctor` and `crew init` (they walk the registry), `src/invoke.ts`, README's provider table, the install story.
- **Does not hit:** the db schema, the protocol grammar, the round loop's stopping rules.

## Surfaces

| Surface | Role |
|---|---|
| person | installs the CLIs, sets `provider`/`model` in crew.json |
| `src/invoke.ts` | consumes the built Invocation |
| `crew doctor` / `init` | probes the registry |

## See

- Source: `src/providers.ts`, `src/invoke.ts`
