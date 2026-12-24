---
type: object
cluster: protocol
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/prompt.ts
---

# Peer prompt

What every member sees each round, built by `peerPrompt`: identity, the shared goal, the team, the board, the member's own open tasks, the inbox, instructions, and the protocol rules. The same shape for everybody; the run's **flow** (`FlowView`: peers, lead, relay stage) picks the opening line and the instructions — a lead is told to hand work out and review what comes back, a worker to do what it was given and answer its lead, a relay stage to do its part and hand over — and the **mode** (`plan` or `work`) swaps them for propose-and-debate lines. A mode switch is announced in the next prompt (`modeChanged`), and already with the answers to a question if it came meanwhile (`src/run.ts:494`).

## Why this shape

The prompt is the product's social contract in text: who decides the work, stay inside your files, don't push, you may disagree. Because instructions and protocol rules are shipped together (and the rules dropped only for a resumed session that already has them), an agent cannot drift out of compliance over a long run — and `crew up --dry-run` shows exactly what would be sent, for the chosen flow (`dryRunPrompts`, `src/prompt.ts:289`).

## Shape

- `FlowView`: `{kind:'peers'}`, `{kind:'lead', lead}`, `{kind:'relay', order, stage?}` — `src/prompt.ts:12`.
- `peerPrompt` args: config, goal, member, board, inbox, mine, round, maxTurns, mode, modeChanged, flow — `src/prompt.ts:91`; the flow's opening line and stage line — `src/prompt.ts:134`; its instructions — `src/prompt.ts:169`.
- `PROTOCOL_RULES`: the line forms, "exactly one block", "never invent ids" — `src/prompt.ts:21`.
- Renders: `renderBoard` (`src/prompt.ts:48`), `renderInbox` (`src/prompt.ts:68`), `renderTeam` (`src/prompt.ts:75`).

Citations: `src/prompt.ts:91`, `src/prompt.ts:21`, `src/prompt.ts:289`

## Connected to

- **owned-by:** the [run-round](../../processes/run-round.md) loop, which composes the inputs from the [store](../board/store.md).
- **joins:** teaches the [directive](directive.md) grammar; renders [tasks](../board/task.md) and [messages](../mail/message.md).
- **looks-like-but-is-not:** the turn transcript (`## prompt` section) is the saved copy of this text, not a different prompt.

## If you change this

- **Hits:** agent behaviour first (wording is behaviour here); the `--dry-run` output; the kickoff-vs-round and plan-vs-work branches of the loop; the muted-member rule (a member that ignores the block is muted — `src/run.ts:371`); `test/run.test.ts`, `test/prompt.test.ts` and `test/fake-agent.mjs` match on prompt substrings ('first round', 'PLANNING', 'the lead of a crew', 'You go first').
- **Does not hit:** the parser, the db, the window.

## Surfaces

| Surface | Role |
|---|---|
| member agents | the only readers |
| person | audits saved prompts via `crew log`; previews via `--dry-run` |

## See

- Source: `src/prompt.ts`
