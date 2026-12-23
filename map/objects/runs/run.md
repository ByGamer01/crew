---
type: object
cluster: runs
universe: live
status: stale (marked 2026-12-17 on vibe/crew-stop-run: stop support changed this subject; refresh pending)
entity: src/run.ts
---

# Run

One execution of `crew up "<goal>"`. Three faces, one noun: the `runs` table row (status, timestamps), the run folder `.crew/runs/<id>/` (report, run.json, turns/), and the `RunResult` the loop returns to the CLI.

## Why this shape

Everything a run produced stays in the target repo, inspectable without the program: `crew status/report/log` and the web UI read the same folder and db rows later. The program — never a member — writes the report, so nobody grades their own work (`src/report.ts:9`).

## Shape

- Row: `id` (timestamp `YYYY-MM-DD_HH-MM-SS`), `goal`, `status` (`running` → `done`|`failed`), `started_at`, `ended_at`, `report` — `src/db.ts:93`; `finishRun` at `src/db.ts:267`.
- Folder: `report.md` (written by `buildReport` — `src/report.ts:24`), `run.json` (id, goal, rounds, members, tasks, messages, failures), `turns/*.md` — `src/run.ts:97`.
- Status `failed` only when every member's call failed; partial failures finish `done` with a failures list — `src/run.ts:706`.
- `crew up` again on the same goal is a new run; open tasks from a previous run do not carry over (each run's tasks are scoped by `run_id`).

Citations: `src/db.ts:93`, `src/run.ts:56`, `src/report.ts:24`

## Connected to

- **owns:** its [tasks](../board/task.md), [messages](../mail/message.md), [turns](../board/turn.md), member rows, artifacts folder.
- **owned-by:** the [run-round](../../processes/run-round.md) process.
- **looks-like-but-is-not:** "run" is also a CLI word (`crew up` alias `run`) and a `runs` table; the folder id and the row id are the same string.

## If you change this

- **Hits:** the CLI's status/report/log commands (they resolve run ids and paths — `src/cli.ts`), the web server's run list and report route (`src/server.ts:218`, `src/server.ts:218`), the report format, the README's example output.
- **Does not hit:** the protocol grammar, providers, the Electron shell (it only forwards a folder argument).

## Surfaces

| Surface | Role |
|---|---|
| the loop | writes row, folder, report |
| CLI + web UI | read |
| person | reads `report.md`, `.crew/runs/<id>/` |

## See

- Source: `src/run.ts`, `src/db.ts`, `src/report.ts`
