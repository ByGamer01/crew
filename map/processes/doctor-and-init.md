---
type: process
status: verified (2026-12-13, commit 1b61128)
consumes: [../objects/providers/provider.md]
produces: [../objects/config/crew-json.md]
---

# doctor-and-init

The setup pair: `crew init` drafts a `crew.json` from the agent CLIs actually installed, and `crew doctor` shows what is available, with versions, plus the local config.

## Input → Movement → Output

Input is `PATH` and the provider registry. `init` keeps the first three installed built-in providers and writes members named after them with default limits; `doctor` walks the registry with `which`/`describe` and prints a checklist. Output: a new `crew.json`, or a human-readable availability report.

## Why this shape

Setup should cost one command and tell the truth: the team cannot run a CLI that is missing, so `init` only drafts what works here, `doctor` shows versions (a stale CLI is a real failure mode), and `crew up` re-checks before spending quota and refuses to start with unrunnable members (`src/cli.ts:146`).

## Steps

1. `init --force` overwrite guard; fail if a `crew.json` already exists — `src/cli.ts:79`.
2. Keep installed built-ins (`PROVIDERS` minus `custom`, filtered by `which`), first three; fail if none — `src/cli.ts:85`.
3. Write `{ members, limits: { maxTurns: 4, timeoutSeconds: 900 } }` — `src/cli.ts:95`.
4. `doctor`: Agents section via `describe` per provider — `src/cli.ts:100`; Config section re-loads `crew.json` and re-checks each member — `src/cli.ts:108`.

Citations: `src/cli.ts:79`, `src/cli.ts:85`, `src/providers.ts:138`

## If you change this

- **Hits:** [crew-json](../objects/config/crew-json.md) (whatever init writes must load), the [provider](../objects/providers/provider.md) registry, `crew up`'s pre-flight check, README install section, `crew.example.json` (keep in sync).
- **Does not hit:** the db, the loop, the web UI.

## Surfaces

| Surface | Role |
|---|---|
| person | runs init once, doctor when something breaks |
| CLI | writes crew.json / prints the report |

## See

- Objects: [crew-json](../objects/config/crew-json.md), [provider](../objects/providers/provider.md)
- Source: `src/cli.ts`, `src/providers.ts`
