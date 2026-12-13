---
type: object
cluster: board
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/db.ts
---

# Store

The single reader/writer of `.crew/crew.db`: a class over `node:sqlite`'s `DatabaseSync`, owning the whole schema and every query. No other module touches SQL.

## Why this shape

One SQLite file in the target repo is the board, the mailbox and the run log at once, so every consumer (run loop, CLI status/report, web UI) sees the same state without a server. The version check at open refuses the old leader-era db instead of migrating: the data is per-repo scratch state, not a treasure — `src/db.ts:95`.

## Shape

- Six tables: `runs` (with a `mode` column, `plan` or `work`, `src/db.ts:33`), `members`, `tasks`, `messages`, `turns`, `worktrees`; all `create table if not exists`.
- `SCHEMA_VERSION = 5`, stamped into `pragma user_version` on every open; a db written by an older `crew` throws with instructions to delete it (v0.1 leader-era, and any pre-mode schema).
- Every method is scoped by `run_id`; ids are per-database autoincrements, not per-run. `setRunMode` switches a run between `plan` and `work` live (`src/db.ts`).
- Constructor creates the parent dir unless `:memory:` (tests use `:memory:` and temp dirs) — `src/db.ts:86`.

Citations: `src/db.ts:30`, `src/db.ts:83`, `src/db.ts:94`

## Connected to

- **owns:** [tasks](task.md), [messages](../mail/message.md), [turns](turn.md), [member](member.md) rows, run rows.
- **owned-by:** a [run](../runs/run.md) loop instance opens and closes it; `crew status/report` and the web UI open it read-only.
- **looks-like-but-is-not:** the run *folder* (`.crew/runs/<id>/`) is plain files, not the db — see [run](../runs/run.md).

## If you change this

- **Hits:** every consumer — the round loop (`src/run.ts`), `crew status/report/log` (`src/cli.ts`), `statePayload` in the web server (`src/server.ts:51`), `test/db.test.ts`; the schema version and the v0.1 refusal message; the web UI's assumptions about fields.
- **Does not hit:** the [protocol](../protocol/directive.md) grammar, [providers](../providers/provider.md), prompts, the Electron shell.

## Surfaces

| Surface | Role |
|---|---|
| the run loop | writes |
| the CLI status/report commands | reads |
| the web UI | reads (and writes run status on start) |
| tests | read/write against `:memory:` and temp dirs |

## See

- Source: `src/db.ts`
