---
type: process
status: verified (2026-12-13, commit 1b61128)
consumes: [../objects/protocol/directive.md]
produces: [../objects/board/task.md]
---

# claim-and-close

The task lifecycle on the board: `task add` writes it (owned or unowned), `task claim` takes an unowned one first-writer-wins, `task done` closes it — and only the owner closes.

## Input → Movement → Output

Input is a reply's directives; movement is one `apply` pass per turn applying each directive against the [store](../objects/board/store.md), logging what happened to the terminal; output is board state, plus a per-directive verdict line (claimed / could not claim / closed / does not exist / belongs to someone else).

## Why this shape

Ownership is enforced by guarded SQL updates, not by the agents' good behaviour: `where assignee is null` makes two simultaneous claims settle with one winner (`src/db.ts:355`), and `where … (assignee is null or assignee = ?)` makes "only the owner closes" a property of the update itself (`src/db.ts:364`). A member that closes someone else's task is told so and nothing changes — the loop never repairs, reassigns or retries. The one exception is a member that is out ([run-round](run-round.md), step 7): `releaseTasks` leaves its open tasks unowned, for others to claim (`src/db.ts:384`).

## Steps

1. `apply` parses the reply; zero directives mute the member for the run — `src/run.ts:360`.
2. `task-add`: unowned flag decides `assignee` (null vs the member); the row is created open — `src/run.ts:368`.
3. `task-claim`: `claimTask` — false means already taken or closed, logged, not fatal; with `for <member>` it claims for that teammate, so unowned work is handed out without a second task and what waits for it still waits — `src/run.ts:382`.
4. `task-done`: unknown id → "does not exist"; otherwise `completeTask` with the member's result — `src/run.ts:402`.
5. `done` directive: parsed, no-op — `src/run.ts:437`.

Citations: `src/run.ts:357`, `src/db.ts:350`, `src/db.ts:361`

## If you change this

- **Hits:** [task](../objects/board/task.md) card, the [peer-prompt](../objects/protocol/peer-prompt.md) instructions ("Only the owner closes a task"), `test/db.test.ts`, `test/run.test.ts`, the README protocol table.
- **Does not hit:** providers, the web UI (it only reads board state), the report format.

## Surfaces

| Surface | Role |
|---|---|
| member agents | claim/close via directives |
| the loop | applies and logs |
| person | reads the verdicts in the live output and the report |

## See

- Objects: [task](../objects/board/task.md), [store](../objects/board/store.md), [directive](../objects/protocol/directive.md)
- Source: `src/run.ts`, `src/db.ts`
