---
type: object
cluster: mail
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/db.ts
---

# Message

One letter between peers, carried by the program: a row in the `messages` table, addressed by member name, optionally about a task.

## Why this shape

Peers are separate CLI processes that cannot see each other; the mailbox is the only side-channel besides the board. Delivery is pull per round — the unread batch is rendered into the member's next prompt and marked read after its turn — so no agent ever blocks on another (`src/run.ts:587`).

## Shape

- Columns: `id`, `run_id`, `from_name`, `to_name`, `task_id` (nullable), `body`, `read` (0|1), `created_at` — `src/db.ts:130`.
- Written by `Store.send` (`src/db.ts:417`): for a `msg` directive (`src/run.ts:423`), and by the loop itself for news a member must hear, such as a closed or dropped task, the check's verdict or a member that is out (`src/run.ts:559`).
- Read cycle: `unreadFor` selects `read = 0` for one member (`src/db.ts:424`); the loop marks exactly that batch read after the member's turn (`src/run.ts:587`) — mail sent during a round is first seen the next round.
- `to_name` is not validated against the member list: a typo'd addressee's mail simply sits unread; the parser only checks the shape — `src/protocol.ts:36`.

Citations: `src/db.ts:130`, `src/db.ts:417`, `src/db.ts:424`, `src/run.ts:587`

## Connected to

- **owns:** nothing.
- **owned-by:** a [run](../runs/run.md).
- **joins:** optional [task](../board/task.md) by `task_id`; [members](../board/member.md) by name.
- **looks-like-but-is-not:** the `msg` directive is the wire form; this row is the delivered letter.

## If you change this

- **Hits:** [peer-prompt](../protocol/peer-prompt.md) (`renderInbox`), the [mail-delivery](../../processes/mail-delivery.md) cycle, the report's Conversation section (`src/report.ts:75`), `crew status` mailbox view, the web UI, `test/db.test.ts`.
- **Does not hit:** task ownership rules, providers, the Electron shell.

## Surfaces

| Surface | Role |
|---|---|
| member agents | write via `msg` directives, read via their prompt |
| person / CLI / web UI | read the mailbox and the report |

## See

- Source: `src/db.ts`, applied in `src/run.ts`
