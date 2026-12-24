---
type: object
cluster: protocol
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/protocol.ts
---

# Directive

The wire protocol: the ` ```crew ` fenced block an agent ends its reply with, parsed into a `Directive[]`. Agents are ordinary CLI processes with no way to call back — this block is their only channel into crew.

## Why this shape

Every member uses the same line forms to add, claim, close and hand out work and to write to anybody; the run's flow only changes what the prompt asks of each one. The block is deliberately a tiny line grammar, not JSON, because the writers are LLMs whose reliability drops with format complexity; anything unparseable is ignored loudly (the member gets muted), not guessed at (`src/run.ts:371`).

## Shape

- Only the last ```` ```crew ```` block counts; a fenced sample inside it stays part of it — `src/protocol.ts:79`.
- `Directive` union: `msg`, `task-add` (with `unowned` and `for`), `task-claim` (with `for`), `task-done`, `done`, `ask` — `src/protocol.ts:24`.
- Line forms: `task add:`, `task add unowned:`, `task add for <member>:` (also `task add @<member>:`), `task claim <id>` (also `for <member>`), `task done <id>:` (also `<id> done:`), `msg <member> [#<id>]:`, `ask <member>:` (answered within the round — `src/protocol.ts:50`), `done:` — `src/protocol.ts:36`, `src/protocol.ts:42`.
- Continuation lines wrap onto the current `msg` / `task-done` / `done` but are dropped after a claim or an add; empty directives are filtered out at the end — `src/protocol.ts:214`.

Citations: `src/protocol.ts:24`, `src/protocol.ts:79`, `src/protocol.ts:69`

## Connected to

- **owned-by:** a peer reply (the turn transcript holds the raw text).
- **joins:** applied one-by-one against the [store](../board/store.md) in the loop's `apply` (`src/run.ts:368`); a task handed (`task add for`, `task claim … for`) to someone outside the crew, or out of the run, stays with the giver (`src/run.ts:363`).
- **looks-like-but-is-not:** the `done:` summary is parsed and then a no-op in `apply` (`src/run.ts:448`) — it is a turn summary for humans, not a close.

## If you change this

- **Hits:** [peer-prompt](peer-prompt.md) (`PROTOCOL_RULES` must teach the same forms — `src/prompt.ts:21`), the loop's `apply` switch (`src/run.ts:368`), the README's protocol example, `test/protocol.test.ts`, `test/run.test.ts` (fixture replies).
- **Does not hit:** the db schema, providers, the window (it reads the db, never raw replies).

## Surfaces

| Surface | Role |
|---|---|
| member agents | write blocks |
| the run loop | parses and applies |
| person | reads the grammar in README/prompt |

## See

- Source: `src/protocol.ts`
