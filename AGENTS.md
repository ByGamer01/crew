# crew

A crew of local coding agents: peers on a shared board and mailbox, driven through the agent CLIs you already have. This file only routes; the code and the map hold the content.

## Where things live

| Place | What it holds |
|---|---|
| `src/` | the program: one module per job (see below) |
| `test/` | `node --test` suite; `npm test` |
| `desktop/` | native window (Rust + GPUI) around `crew ui`; its look follows T3 Code |
| `src/web/` | the single-page app the UI server serves |
| `map/` | the System map: cards citing the code; open `map/AGENTS.md` first |

`src/` modules: `cli.ts` (entry, all commands) · `config.ts` (crew.json types + loader) · `run.ts` (the round loop) · `prompt.ts` (what each agent sees) · `invoke.ts` (spawn one agent call) · `protocol.ts` (the ```crew block grammar) · `db.ts` (Store, `.crew/crew.db`) · `providers.ts` (agent CLI registry) · `report.ts` (end-of-run report) · `server.ts` (local web app) · `ui.ts` (terminal paint).

## Route by what you want

| If you | Go to |
|---|---|
| want to understand a module, table or artifact | [map/AGENTS.md](map/AGENTS.md) → the cluster → the card |
| are about to change something and ask "what else moves?" | [map/effects/CONTEXT.md](map/effects/CONTEXT.md) |
| want the CLI commands or install steps | `README.md` (`node src/cli.ts --help`) |
| want to run the checks | `npm test` (Node ≥ 24) |

## The rules

- The code is the source of truth. `map/` cites it (`path:line`) and never restates behavior as a second spec.
- Nothing in this repo calls a model API: `crew` drives installed CLIs (`claude`, `agy`, `codex`, `ollama`, or a custom command).
- Conventional commits, no attribution lines.
