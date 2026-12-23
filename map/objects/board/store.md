---
type: object
cluster: board
universe: live
status: stale (marked 2026-12-17 on vibe/crew-stop-run: stop support changed this subject; refresh pending)
entity: src/db.ts
---

# Store

The single reader/writer of `.crew/crew.db`: a class over `node:sqlite`'s `DatabaseSync`, owning the whole schema and every query. No other module touches SQL.

## Why this shape

One SQLite file in the target repo is the board, the mailbox and the run log at once, so every consumer (run loop, CLI status/report, the window) sees the same state without a server. The version check at open refuses only the crew 0.1 database; columns added since then are added in place, with defaults, so a repo keeps its history — `src/db.ts:78`.

## Shape

- Tables: `runs` (with `mode`, `plan` or `work`, and `flow` + `lead`, and `check_passed`, how the last check ended — `src/db.ts:93`; `Flow` at `src/db.ts:27`), `members` (with the CLI `session` each one resumes and the run's `effort`), `tasks` (with the `author` who wrote it and `given` when it was handed over — `src/db.ts:32`), `messages`, `turns`, `usage`, `worktrees`; all `create table if not exists`.
- `SCHEMA_VERSION = 11`, stamped into `pragma user_version`; an older db gets the missing columns from `ADDED_COLUMNS` — `src/db.ts:58`, `src/db.ts:78`.
- Every method is scoped by `run_id`; ids are per-database autoincrements, not per-run. `setRunMode` switches a run between `plan` and `work` live; `reopenTask` puts a task back on its closer's list after a failed check (`src/db.ts:379`) and `releaseTasks` takes a member's open ones off its hands when it is out (`src/db.ts:384`); `reopenRun` and `saveSession` let a finished run be taken up again — `src/db.ts:251`, `src/db.ts:255`.
- Constructor creates the parent dir unless `:memory:` (tests use `:memory:` and temp dirs) — `src/db.ts:202`.

Citations: `src/db.ts:58`, `src/db.ts:93`, `src/db.ts:314`

## Connected to

- **owns:** [tasks](task.md), [messages](../mail/message.md), [turns](turn.md), [member](member.md) rows, run rows.
- **owned-by:** a [run](../runs/run.md) loop instance opens and closes it; `crew status/report` and the web UI open it read-only.
- **looks-like-but-is-not:** the run *folder* (`.crew/runs/<id>/`) is plain files, not the db — see [run](../runs/run.md).

## If you change this

- **Hits:** every consumer — the round loop (`src/run.ts`), `crew status/report/log` (`src/cli.ts`), `statePayload` in the web server (`src/server.ts:69`), `test/db.test.ts`; the schema version and the v0.1 refusal message; the web UI's assumptions about fields.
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
