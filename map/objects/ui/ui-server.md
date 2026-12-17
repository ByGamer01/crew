---
type: object
cluster: ui
universe: live
status: stale (marked 2026-12-17 on vibe/crew-stop-run: stop support changed this subject; refresh pending)
entity: src/server.ts
---

# UI server

The local JSON API behind the native window: a `node:http` server over the target repo's `.crew/crew.db` and `crew.json`. No page, no browser: only the [desktop shell](desktop-shell.md) talks to it. Started by the internal `crew serve` (`src/cli.ts:642`); the tests drive it with `createUiServer` (`src/server.ts:183`).

## Why this shape

The server is the single reader of state and the only thing that spawns agents, so the window stays glue; a run started from the window goes through the same `runTeam` as the CLI. The web page it used to serve was dropped on 2026-12-13: the app is the native window.

## Shape

- Routes: `GET /api/state` (repo, git branch, config, effort levels per provider, run list, the run's members, tasks, messages, turns with their summaries, spend, mode, the last run error, why crew.json cannot be read (`configError`), and a sign-in in progress — `statePayload`, `src/server.ts:117`), `GET /api/providers` (every provider, installed first, with its sign-in status — `src/server.ts:224`), `POST /api/providers` and `/api/providers/remove` (the user's own providers — `src/server.ts:229`), `POST /api/members` (a seat for a provider in crew.json; a crew.json that does not parse is refused, never rewritten — `src/server.ts:249`), `POST /api/permission` (edits or full for the named members — `src/server.ts:264`), `POST /api/personal` (load the user's own CLI setup or not — `src/server.ts:275`), `POST /api/runs` (start a run: goal, optional `mode`, `members` to take part of crew.json (their order is a relay's order), `effort` per member, `flow` and `lead` — `src/server.ts:418`), `POST /api/say` (a message from you; `to: "all"` reaches every member of the run; written into a finished run, it takes the run up again with the same board and CLI sessions — `src/server.ts:386`, `src/server.ts:418`), `POST /api/mode`, `POST /api/install` (the registry's install line in a terminal window, or its download page — `src/server.ts:287`), and the sign-in routes `/api/login` (a terminal window for CLIs that need one — `src/server.ts:301`), `/api/login/input`, `/api/logout`.
- One active run at a time per server (`active: ActiveRun | null` — `src/server.ts:185`).
- `startUi` listens on the given port (`0` = any free one) and prints one JSON line with the URL: the window's contract (`src/server.ts:545`).
- Body limit 1 MB (`readBody`, `src/server.ts:21`); binds `127.0.0.1` only.

Citations: `src/server.ts:117`, `src/server.ts:386`, `src/server.ts:545`

## Connected to

- **owns:** the in-memory active-run slot and the running sign-ins.
- **owned-by:** the [desktop shell](desktop-shell.md), which spawns `crew serve`.
- **joins:** reads [store](../board/store.md) and [crew.json](../config/crew-json.md); starts [run-round](../../processes/run-round.md).
- **looks-like-but-is-not:** `src/ui.ts` is terminal paint for the CLI; this is the API behind the window.

## If you change this

- **Hits:** the desktop shell (it parses the JSON line and every payload field it renders — `parse_state` in `desktop/src/state.rs`), `test/server.test.ts`, `test/auth.test.ts`.
- **Does not hit:** the round loop, the protocol, the db schema.

## Surfaces

| Surface | Role |
|---|---|
| desktop shell | spawns it, reads state, sends runs and messages |
| tests | drive `createUiServer` directly |

## See

- Source: `src/server.ts`
