---
type: process
status: stale (marked 2026-12-17 on vibe/crew-stop-run: stop support changed this subject; refresh pending)
consumes: [../objects/config/crew-json.md, ../objects/protocol/directive.md]
produces: [../objects/runs/run.md, ../objects/board/task.md]
---

# run-round

One execution of the team on a goal, or one more pass of a finished run you wrote into. The run's **flow** decides who is woken when: `peers` (everyone, in parallel), `lead` (one member hands the work out and reviews what comes back) or `relay` (the members in order, each handing over). Each round applies every reply's directives, until the board's open work is gone or the turn budget is. The mode (`plan` or `work`) picks the instructions and is re-read every round, so the human can switch it mid-run; each call reads it too, and while it is `plan` the CLI is started read-only (`src/run.ts:290`).

## Input → Movement → Output

Input is a repo, a goal and a [crew.json](../objects/config/crew-json.md), plus an optional flow and lead, or a `resume` (a finished run id and your message). The loop saves [turns](../objects/board/turn.md), applies [directives](../objects/protocol/directive.md) to the [store](../objects/board/store.md) and stores each member's CLI session so the next turn, or a later follow-up, resumes the same conversation. Output is a [run](../objects/runs/run.md): db rows, a folder with transcript/report/run.json, and a `RunResult`.

## Why this shape

The program is only the scrum master: it never decides what the work is, and it stops on the *board*, not on the mail — two peers politely answering each other forever would otherwise never stop. The exceptions are a lead with results to review and the first round after your follow-up (`src/run.ts:668`). A member that ignores the protocol is muted for the rest of the run (`src/run.ts:371`).

## Steps

1. Resolve limits, the flow and the lead (`resolveFlow`, `src/config.ts:85`); a resumed run keeps its own flow, goal and stored sessions — `src/run.ts:87`, `src/run.ts:108`.
2. Turns already taken set the numbering offset, so a follow-up continues after them — `src/run.ts:151`.
3. Start — `src/run.ts:612`:
   - resume: your message goes to the member you named, else the lead in a lead run, else everyone;
   - relay: each member takes one turn in order, reading what the one before handed over (`src/run.ts:618`);
   - otherwise round 0: the lead alone, or everyone, reads the repo and writes the board; an empty board falls back to the goal as one task (`src/run.ts:627`).
4. Rounds: stop when no open tasks, unless a lead has results to review or you just wrote in; wake members with unread mail or their own open work, plus whoever may take unclaimed work (in a lead run, only the lead) — `src/run.ts:650`, `src/run.ts:674`. A turn marks its mail read only if the call succeeded — `src/run.ts:598`.
5. An `ask` puts the question to that teammate at once, in its own conversation, and resumes the asker in the same round with the answer; once per turn — `src/run.ts:460`.
6. With a `check` command in crew.json, crew runs it after a round that closed tasks; a failure reopens them for their closer with the output — `src/run.ts:518`.
7. A member whose calls fail in two rounds with no good one in between is out for the rest of the pass: its open tasks go back on the board without an owner and the human gets a note, as does whoever can place them (the lead; the peers, if there is something to take). What you write to it, and to nobody else, goes on the board too (`src/run.ts:652`). With the lead out, the rest go on as peers. When nobody's calls get through, nothing moves (a member not called yet counts as working). In memory only, so a continued run calls it again — `src/run.ts:570`.
8. Closing a task someone else wrote sends its author `closed #id: result` — how a lead hears back — `src/run.ts:425`.
9. Write `report.md` and `run.json`; finish `failed` only if no call got through — `src/run.ts:704`.

Citations: `src/run.ts:56`, `src/run.ts:612`, `src/run.ts:650`

## If you change this

- **Hits:** the window's flow button and `/api/say` (a finished run is resumed through it), `crew up --lead/--relay` and `crew continue`, `test/flows.test.ts`, [claim-and-close](claim-and-close.md) and [mail-delivery](mail-delivery.md) (both live inside the loop), the report, the CLI's `crew up` flow, `test/run.test.ts`, README's sample output.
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
