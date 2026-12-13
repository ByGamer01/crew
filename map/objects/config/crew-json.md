---
type: object
cluster: config
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/config.ts
---

# crew.json

The team definition, one file in the *target* repo (not this one): members and limits. `crew init` drafts it from the agent CLIs found on PATH; `crew.example.json` in this repo shows the shape.

## Why this shape

Per-repo plain JSON because the factory is configured once and read at every run: `crew up`, the web UI's start button and the doctor all load the same file, so there is exactly one place a team is defined. The leftover `leader` field is deliberately tolerated with a warning rather than a hard error, so old configs keep running while telling the owner to delete it (`src/config.ts:44`).

## Shape

- `Config`: `members: MemberConfig[]`, optional `limits { maxTurns, timeoutSeconds }` — `src/config.ts:15`; defaults applied in the loop: 4 turns, 900 s per call (`src/run.ts:31`).
- `loadConfig` throws if the file is missing or has no members — `src/config.ts:31`.
- Read by: the CLI (`crew up`, `doctor`), the web server (`statePayload` tries and shows null — `src/server.ts:51`), the loop.
- Example: `crew.example.json` at the repo root.

Citations: `src/config.ts:15`, `src/config.ts:23`, `src/config.ts:31`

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
