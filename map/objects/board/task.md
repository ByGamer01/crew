---
type: object
cluster: board
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/db.ts
---

# Task

A unit of claimable work on the shared board; code name `TaskRow`, lives in the `tasks` table.

## Why this shape

Ownership is the whole point of the board: what a member writes with `task add:` becomes theirs, claiming is first-writer-wins, and only the owner closes. That is what keeps peers from grading each other's or their own work without meaning to — the program, not a member, decides what "closed" means (`src/db.ts:361`).

## Shape

- Columns: `id` (autoincrement, internal), `n` (the number agents quote, counted per run so every chat starts at #1), `run_id`, `title`, `assignee` (null = unowned, free for anyone), `status` (`open`|`done`), `result` (what the closer says it changed), `created_at` — `src/db.ts:116`.
- Claim: succeeds if the task is open and unassigned; re-claiming your own is a no-op that succeeds; `update … where assignee is null` makes concurrent first claims lose cleanly — `src/db.ts:355`.
- Close: only the assignee (or anyone, if unowned) closes an open task; one `update` guarded by `status = 'open' and (assignee is null or assignee = ?)` — `src/db.ts:364`.
- Release: when its owner is out of the run, an open task goes back to unowned, waiting ones included, and stops counting as `given` — `src/db.ts:384`, called by `src/run.ts:553`.
- Created only via the `task-add` directive applied in the run loop (`src/run.ts:360`), or the fallback: if round 0 leaves the board empty because a turn failed or ignored the protocol, the goal itself becomes one unowned task (`src/run.ts:631`). When everyone answered and nobody wrote work, the message asked for none ("hola") and the run ends on the empty board (`src/run.ts:628`).

Citations: `src/db.ts:116`, `src/db.ts:314`, `src/db.ts:329`, `src/db.ts:361`

## Connected to

- **owns:** nothing.
- **owned-by:** a [run](../runs/run.md); ids are unique across runs (autoincrement) but always queried scoped by `run_id`.
- **joins:** [messages](../mail/message.md) may carry `task_id`; a [turn](turn.md) is taken to move tasks.
- **looks-like-but-is-not:** the `task done <id>` directive is the wire form, not the task itself — see [directive](../protocol/directive.md).

## If you change this

- **Hits:** [directive](../protocol/directive.md) grammar and its parser; the round loop's `apply` (`src/run.ts:349`); [peer-prompt](../protocol/peer-prompt.md) (renders the board, teaches the ids); [store](store.md) queries (`openTasksFor`, `unclaimedTasks` — `src/db.ts:335`, `src/db.ts:343`); the report and the web UI board view; `test/db.test.ts`, `test/run.test.ts`.
- **Does not hit:** [providers](../providers/provider.md), `src/invoke.ts`, the Electron shell.

## Surfaces

| Surface | Role |
|---|---|
| member agents | write via directives only (add/claim/done) |
| the CLI (`crew status`, `crew report`) | reads |
| the web UI | reads (board view, run page) |
| `crew` the program | creates the fallback task, writes status/result |

## See

- Source: `src/db.ts`, applied in `src/run.ts`
- As-built run example: any `.crew/runs/<id>/report.md` in a target repo
