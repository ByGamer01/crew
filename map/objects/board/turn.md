---
type: object
cluster: board
universe: live
status: stale (marked 2026-12-17 on vibe/crew-stop-run: stop support changed this subject; refresh pending)
entity: src/run.ts
---

# Turn

One call to one member in one round. Two homes, one noun: the `turns` table row (index + error) and the transcript file `.crew/runs/<id>/turns/<member>-<round>.md` (full prompt and reply).

## Why this shape

The transcript is the audit trail that makes "nobody grades their own" checkable by a human later: every prompt the program sent and every reply the agent gave is on disk, unedited. The db row exists so status pages can show exit codes and failures without parsing markdown.

## Shape

- Table: `run_id`, `member`, `n` (round), `exit_code`, `error`, `summary` (its `done:` line), `reply` (what it said to people, before its crew block — `replyProse`, `src/protocol.ts:53`; the chat shows it as the member's message), `started_at`, `ended_at` — `src/db.ts:159`; written by `recordTurn` (`src/db.ts:445`).
- File: `<member>-<round, 0-padded>.md` with `## prompt` and `## reply` fenced sections plus an `error:` line when the call failed — `saveTurn`, `src/run.ts:243`.
- Both are written by `takeTurn` after every call, success or failure — `src/run.ts:272`.

Citations: `src/db.ts:159`, `src/run.ts:243`, `src/run.ts:272`

## Connected to

- **owned-by:** a [run](../runs/run.md); `crew log` prints these files by member filter (`src/cli.ts`).
- **joins:** the [member](member.md) by name; failures surface in the run result and report.
- **looks-like-but-is-not:** a round is many turns in parallel (one per active member), not one turn.

## If you change this

- **Hits:** `crew log` (reads the files by name pattern — `src/cli.ts:569`), the run loop's `takeTurn`, the report's failure list, `test/run.test.ts` (asserts turn files exist).
- **Does not hit:** the db schema of tasks/messages, providers, the web UI's board view (it shows turn counts from `members.turns` instead).

## Surfaces

| Surface | Role |
|---|---|
| the run loop | writes both homes |
| person (`crew log`) | reads the transcript files |
| the web UI | reads the `turns` count from members, not these files |

## See

- Source: `src/run.ts`, `src/db.ts`
