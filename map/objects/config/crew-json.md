---
type: object
cluster: config
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/config.ts
---

# crew.json

The team definition, one file in the *target* repo (not this one): members, the flow and limits. `crew init` drafts it from the agent CLIs found on PATH; `crew.example.json` in this repo shows the shape.

## Why this shape

Per-repo plain JSON because the factory is configured once and read at every run: `crew up`, the web UI's start button and the doctor all load the same file, so there is exactly one place a team is defined. A crew 0.1 `leader` field still works: it becomes a lead run with that member as lead (`src/config.ts:118`).

## Shape

- `Config`: `members: MemberConfig[]`, optional `flow` (`peers`, `lead`, `relay`) and `lead`, optional `limits { maxTurns, timeoutSeconds, maxUsd }` — `src/config.ts:31`; defaults applied in the loop: 4 turns, 900 s per call.
- `check`: a shell command crew runs after a round that closed tasks, so tests run even when no member may run commands; `crew init` drafts it with `guessCheck` — `src/config.ts:42`.
- `resolveFlow` picks the run's flow and lead (a run's `--lead`/`--relay` or the window's choice over crew.json) and refuses a lead outside the crew — `src/config.ts:85`.
- `loadConfig` throws if the file is missing, has no members or names a lead that is not one — `src/config.ts:112`.
- Read by: the CLI (`crew up`, `doctor`), the web server (`statePayload` tries and shows null — `src/server.ts:69`), the loop.
- Example: `crew.example.json` at the repo root.

Citations: `src/config.ts:31`, `src/config.ts:85`, `src/config.ts:112`

## Connected to

- **owns:** the [members](../board/member.md).
- **joins:** limits flow into [run-round](../../processes/run-round.md); permission fields into [provider](../providers/provider.md) invocations.
- **looks-like-but-is-not:** `.crew/` (state) is not config; `crew.example.json` is documentation, never loaded.

## If you change this

- **Hits:** every consumer named above, `crew init` (it writes the file), `crew.example.json` (must stay in sync), README, `test/run.test.ts` and `test/server.test.ts` fixtures.
- **Does not hit:** the db schema, the protocol grammar, the desktop shell.

## Surfaces

| Surface | Role |
|---|---|
| person | writes/edits (often via `crew init`) |
| CLI, server, loop | read at start of every run |
| member agents | never see it (only its effects in the prompt) |

## See

- Source: `src/config.ts`, example: `crew.example.json`
