---
type: process
status: verified (2026-12-13, commit 1b61128)
consumes: [../objects/config/crew-json.md, ../objects/protocol/directive.md]
produces: [../objects/runs/run.md, ../objects/board/task.md]
---

# run-round

One execution of the team on a goal: all peers in parallel per round, applying each reply's directives, until the board's open work is gone or the turn budget is. The run's mode (`plan` or `work`) picks the instructions peers get, and it is re-read from the store every round so the human can switch it mid-run (`crew mode`, the app) — the next prompt announces the switch in the same conversation.

## Input → Movement → Output

Input is a repo, a goal and a [crew.json](../objects/config/crew-json.md). The loop runs every member concurrently each round, saving [turns](../objects/board/turn.md) and applying each reply's [directives](../objects/protocol/directive.md) to the [store](../objects/board/store.md); it repeats while open tasks exist. Output is a [run](../objects/runs/run.md): db rows, a folder with transcript/report/run.json, and a `RunResult`.

## Why this shape

The program is only the scrum master — it never decides what the work is, and it stops on the *board*, not on the mail: two peers politely answering each other forever would otherwise never stop (`src/run.ts:152`). A member that ignores the protocol is muted for the rest of the run rather than retried (`src/run.ts:93`).

## Steps

1. Resolve limits: `maxTurns` (default 4), `timeoutSeconds` (default 900) — `src/run.ts:31`.
2. Create the run id, `.crew/runs/<id>/turns/` and the [store](../objects/board/store.md); register members — `src/run.ts:36`.
3. Round 0, all members in parallel: prompt with an empty board; apply directives — `src/run.ts:125`. If the board is still empty, the goal becomes one unowned task — `src/run.ts:144`.
4. Rounds 1..maxTurns: stop if no open tasks (`src/run.ts:152`); pick active members (not muted, has unread mail, own open tasks, or open work exists — `src/run.ts:158`); run them in parallel, each with board + inbox + own tasks; mark mail read; apply directives — `src/run.ts:166`.
5. Write `report.md` and `run.json`; finish the run `failed` only if *every* member failed, else `done` — `src/run.ts:187`, `src/run.ts:195`.

Citations: `src/run.ts:29`, `src/run.ts:125`, `src/run.ts:149`

## If you change this

- **Hits:** [claim-and-close](claim-and-close.md) and [mail-delivery](mail-delivery.md) (both live inside the loop), the report, the CLI's `crew up` flow, `test/run.test.ts`, README's sample output.
- **Does not hit:** the protocol grammar itself, providers' flag tables, the db schema, the web page.

## Surfaces

| Surface | Role |
|---|---|
| `crew up` / web UI start | trigger |
| member agents | do the turns |
| person | reads the report and turns |

## See

- Objects: [run](../objects/runs/run.md), [task](../objects/board/task.md), [turn](../objects/board/turn.md)
- Source: `src/run.ts`
