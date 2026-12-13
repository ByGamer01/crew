---
type: object
cluster: ui
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/server.ts
---

# UI server

The local web app of a target repo: `node:http` server that serves one page (`src/web/index.html`) plus a small JSON API over the same `.crew/crew.db` and `crew.json`. Started by `crew ui`; the tests drive it with `createUiServer`.

## Why this shape

A browser tab needed zero install beyond Node, and the server is the single reader of state — the page never touches the db or spawns agents itself; a run started from the page goes through the same `runTeam` as the CLI (`src/server.ts:146`).

## Shape

- Routes: `GET /` (the page), `GET /api/state` (repo, config, run list, board, mail, active run, the run's `mode` — `statePayload`, `src/server.ts:51`), `GET /api/report`, `POST /api/runs` (start a run; goal + config, optional `mode`), `POST /api/mode` (switch a run between `plan` and `work` live: same run, same peer conversations).
- One active run at a time per server (`active: ActiveRun | null` — `src/server.ts:105`), run in a child process (`spawn` — `src/server.ts:7`).
- `startUi` picks a port (default 4321), optionally opens the browser, and with `--json` prints one JSON line with the URL instead — the desktop shell's contract (`src/server.ts:212`).
- Body limit 1 MB (`src/server.ts:34`); port 0 means "assign one".

Citations: `src/server.ts:103`, `src/server.ts:51`, `src/server.ts:212`

## Connected to

- **owns:** the in-memory active-run slot.
- **owned-by:** `crew ui` (CLI) and the [desktop shell](desktop-shell.md) (spawns the same command).
- **joins:** reads [store](../board/store.md) and [crew.json](../config/crew-json.md); starts [run-round](../../processes/run-round.md).
- **looks-like-but-is-not:** `src/ui.ts` is terminal paint for the CLI; this is the app. The desktop window adds nothing but a frame.

## If you change this

- **Hits:** `src/web/index.html` (the page's API expectations), the desktop shell (it parses the `--json` line), `test/server.test.ts`, the `crew ui` help text.
- **Does not hit:** the round loop, the protocol, the db schema.

## Surfaces

| Surface | Role |
|---|---|
| person (browser or desktop window) | reads state, starts runs |
| desktop shell | spawns it, reads its JSON line |
| tests | drive `createUiServer` directly |

## See

- Source: `src/server.ts`, page: `src/web/index.html`
