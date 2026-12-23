---
type: object
cluster: board
universe: live
status: verified (2026-12-13, commit 1b61128)
entity: src/config.ts
---

# Member

One peer of the team. Two homes, one noun: the `crew.json` entry (`MemberConfig`, `src/config.ts:6`) and the `members` table row (`src/db.ts:105`).

## Why this shape

A member is only: a name the others see, the provider that runs it, an optional model and role for the prompt, a turn counter for the report and the CLI session it resumes. Roles are flavour text in the prompt (`src/prompt.ts:75`), never dispatch logic: work is assigned only by members themselves (`task add for`), as a lead does in a lead run.

## Shape

- `MemberConfig`: `name`, `provider`, optional `model`, `role`, `command` (custom provider only), `permission` (`edits` default | `full`) — `src/config.ts:6`.
- `members` table: `run_id`, `name`, `provider`, `model`, `role`, `turns` (bumped per turn — `src/db.ts:309`); primary key `(run_id, name)` — `src/db.ts:105`.
- `loadConfig` refuses a `crew.json` with zero members or a lead outside the crew; a crew 0.1 `leader` becomes a lead run — `src/config.ts:112`.
- The child process gets the member identity in its environment: `CREW_MEMBER`, `CREW_PROVIDER` (`src/invoke.ts:52`).

Citations: `src/config.ts:6`, `src/db.ts:105`, `src/invoke.ts:52`

## Connected to

- **owns:** its claimed [tasks](task.md).
- **owned-by:** a [crew.json](../config/crew-json.md) config; a [run](../runs/run.md) row set.
- **joins:** [messages](../mail/message.md) by `from_name`/`to_name`; [turns](turn.md) by name.
- **looks-like-but-is-not:** "provider" is how it is run, not who it is; two members can share one provider.

## If you change this

- **Hits:** [peer-prompt](../protocol/peer-prompt.md) (`renderTeam`, role sentence); [provider](../providers/provider.md) lookup in `src/invoke.ts`; `crew doctor` and `crew init` output (`src/cli.ts`); the run loop's member iteration and muted set (`src/run.ts:110`, `src/run.ts:130`); the report header.
- **Does not hit:** the [directive](../protocol/directive.md) grammar (names appear in `msg` lines but parsing does not know members), the db schema for tasks/messages.

## Surfaces

| Surface | Role |
|---|---|
| person | writes crew.json (`crew init` drafts it) |
| member agents | see the team in the prompt; never the config |
| the CLI / web UI | read for status and the report |

## See

- Source: `src/config.ts`, `src/db.ts`
