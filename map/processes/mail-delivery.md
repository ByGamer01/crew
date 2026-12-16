---
type: process
status: verified (2026-12-13, commit 1b61128)
consumes: [../objects/protocol/directive.md]
produces: [../objects/mail/message.md]
---

# mail-delivery

How a letter reaches a peer: `msg` directives insert rows; delivery happens on the member's *next* turn, when the unread batch is rendered into its prompt and marked read after the turn.

## Input → Movement → Output

Input is `msg <member> [#<id>]: <text>` directives during any turn. The loop, before calling a member, selects its unread messages, renders them as the prompt's Inbox section, and after the member's turn marks exactly that batch read. Output: the member sees the mail one round after it was sent, per sender.

## Why this shape

Peers run in parallel and cannot interrupt each other, so the mailbox is pull-based and idempotent: marking the batch read *after* the turn (not when read) guarantees a message survives into the next prompt if the call fails (`src/run.ts:532`). Delivery lags by one round by design — the prompt says "messages since your last turn".

## Steps

1. `msg` directive → `Store.send` inserts a row addressed by name, optionally tagged with the task — `src/run.ts:374`, `src/db.ts:425`.
2. Before each member turn, round 0 included (the opener may already have written): `unreadFor` selects `read = 0` rows for that member — `src/run.ts:200`, `src/db.ts:421`.
3. `renderInbox` puts them in the prompt — `src/prompt.ts:68`.
4. After the member's turn: `markRead` flips exactly the batch selected in step 2 — `src/run.ts:532`, `src/db.ts:416`.

Citations: `src/run.ts:374`, `src/run.ts:200`, `src/run.ts:532`

## If you change this

- **Hits:** [message](../objects/mail/message.md) card, the prompt's Inbox section, `crew status`'s unread counts, the web UI's mail view, the report's Conversation section, `test/db.test.ts`.
- **Does not hit:** task ownership, the stopping rule (mail alone never keeps a round alive — `src/run.ts:581`), providers.

## Surfaces

| Surface | Role |
|---|---|
| member agents | send via `msg`, receive via prompt |
| the loop | selects, renders, marks read |
| person | reads mail in `crew status`, the UI, the report |

## See

- Objects: [message](../objects/mail/message.md), [peer-prompt](../objects/protocol/peer-prompt.md)
- Source: `src/run.ts`, `src/db.ts`
