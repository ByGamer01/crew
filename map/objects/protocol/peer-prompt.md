---
type: object
cluster: protocol
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/prompt.ts
---

# Peer prompt

What every member sees each round, built by `peerPrompt`: identity, the shared goal, the team, the board, the member's own open tasks, the inbox, instructions, and the protocol rules. The same shape for everybody; only the rendered state differs — and the run's **mode** (`plan` or `work`) selects which instruction set that is: propose-and-debate in planning, claim-and-execute in work. A mode switch is announced in the next prompt (`modeChanged`).

## Why this shape

The prompt is the product's social contract in text: "no leader, nobody assigns you work", stay inside your files, don't push, you may disagree. Because instructions and protocol rules are shipped together every round, an agent cannot drift out of compliance over a long run — and `crew up --dry-run` shows exactly what would be sent (`dryRunPrompts`, `src/prompt.ts:96`).

## Shape

- `peerPrompt` args: config, goal, member, board, inbox, mine, round, maxTurns, mode (`plan`/`work`), modeChanged; round 0 gets kickoff instructions, later rounds get claim/work/close instructions — planning swaps them for proposal/debate lines and forbids claiming or editing — `src/prompt.ts:51`.
- `PROTOCOL_RULES`: the five line forms, "exactly one block", "never invent ids" — `src/prompt.ts:13`.
- Renders: `renderBoard` (`src/prompt.ts:27`), `renderInbox` (`src/prompt.ts:38`), `renderTeam` (`src/prompt.ts:45`).
- Max turns default 4 flows in from config (`src/config.ts:15`).

Citations: `src/prompt.ts:51`, `src/prompt.ts:13`, `src/prompt.ts:96`

## Connected to

- **owned-by:** the [run-round](../../processes/run-round.md) loop, which composes the inputs from the [store](../board/store.md).
- **joins:** teaches the [directive](directive.md) grammar; renders [tasks](../board/task.md) and [messages](../mail/message.md).
- **looks-like-but-is-not:** the turn transcript (`## prompt` section) is the saved copy of this text, not a different prompt.

## If you change this

- **Hits:** agent behaviour first (wording is behaviour here); the `--dry-run` output; the kickoff-vs-round and plan-vs-work branches of the loop; the muted-member rule (a member that ignores the block is muted — `src/run.ts:91`); `test/run.test.ts` and `test/prompt.test.ts` fixtures match on prompt substrings ('first round', 'PLANNING').
- **Does not hit:** the parser, the db, the web UI.

## Surfaces

| Surface | Role |
|---|---|
| member agents | the only readers |
| person | audits saved prompts via `crew log`; previews via `--dry-run` |

## See

- Source: `src/prompt.ts`
