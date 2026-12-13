---
type: object
cluster: ui
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: desktop/main.cjs
---

# Desktop shell

An Electron main process that shows the same local app in a window: it spawns `crew ui --no-open --port 0 --json` as a child, reads the JSON line with the URL and loads it. The server is a child of the window, so closing the window kills the server.

## Why this shape

"A desktop window, not a browser tab" (v0.5.0) without forking the app: the shell is 143 lines of glue around the UI server, so the browser and the desktop window run identical code. It prefers the user's own `node` (the CLI needs ≥ 24 for `node:sqlite`) and only falls back to Electron-as-node with `ELECTRON_RUN_AS_NODE=1` — `desktop/main.cjs:26`.

## Shape

- Resolves the repo from the first non-flag argv, defaulting to cwd — `desktop/main.cjs:7`.
- Spawns the CLI at `src/cli.ts` relative to itself — `desktop/main.cjs:10`; the child command line is `ui --no-open --port 0 --json` — `desktop/main.cjs:39`.
- `--smoke` flag fails fast with `SMOKE_FAIL` for CI-style checks — `desktop/main.cjs:7`.
- Started only via `crew desktop <folder>`, which resolves the `electron` package — `src/cli.ts:186`. Electron is a dev dependency, not shipped.

Citations: `desktop/main.cjs:39`, `desktop/main.cjs:20`, `desktop/main.cjs:76`

## Connected to

- **owns:** the window and the server child process.
- **owned-by:** `crew desktop` (the CLI spawns the shell).
- **joins:** the [ui-server](ui-server.md) it wraps.
- **looks-like-but-is-not:** not a provider, not a second app: it renders exactly what the browser would.

## If you change this

- **Hits:** the `--json` contract (both sides must change together: `desktop/main.cjs:39` and `startUi` in `src/server.ts:212`), `crew desktop` in `src/cli.ts`, the `desktop` npm script.
- **Does not hit:** the round loop, the protocol, the db.

## Surfaces

| Surface | Role |
|---|---|
| person | opens/reads the window |
| `crew desktop` | spawns it |
| `npm run desktop` | direct entry for development |

## See

- Source: `desktop/main.cjs`
