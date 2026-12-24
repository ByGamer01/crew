---
title: Change-impact index
---

# Effects — "I am changing X, open these cards first"

A catalog, not a waterfall: each row names the cards whose **If you change this** sections you read before touching the code. If this index and a card disagree, the card wins and the index is fixed. The subject tree's own checks (`npm test`) run after any change.

| You are changing… | Open | Because |
|---|---|---|
| the protocol grammar (a directive line form) | [directive](../objects/protocol/directive.md), [peer-prompt](../objects/protocol/peer-prompt.md), [claim-and-close](../processes/claim-and-close.md) | parser, prompt teaching, apply switch, README example and both test suites must move together |
| the db schema (a column, a table) | [store](../objects/board/store.md) first | one owner of all SQL: `user_version`, the v0.1 refusal, every consumer (loop, CLI, `statePayload`), `test/db.test.ts` |
| task ownership rules (claim/close) | [task](../objects/board/task.md), [claim-and-close](../processes/claim-and-close.md) | guarded SQL is the enforcement; prompt wording and tests assert it |
| the prompt text or instructions | [peer-prompt](../objects/protocol/peer-prompt.md), [run-round](../processes/run-round.md) | wording is behaviour; `--dry-run`, turn transcripts and run-test fixtures show diffs |
| the round loop or stopping rule | [run-round](../processes/run-round.md), [run](../objects/runs/run.md) | when rounds stop decides report contents and `RunResult` |
| mail semantics (read/unread, delivery) | [mail-delivery](../processes/mail-delivery.md), [message](../objects/mail/message.md) | the read cycle spans `run.ts`, `db.ts`, `prompt.ts`, status, UI and report |
| a provider's flags or a new provider | [provider](../objects/providers/provider.md), [crew-json](../objects/config/crew-json.md) | registry + `which`/`describe` + init/doctor + README provider table |
| the run modes (plan/work wording, switching, what planning may touch) | [peer-prompt](../objects/protocol/peer-prompt.md), [run-round](../processes/run-round.md), [store](../objects/board/store.md), [ui-server](../objects/ui/ui-server.md), [provider](../objects/providers/provider.md) | the prompt's instruction sets, the loop's per-round mode read, each CLI's read-only start, `setRunMode`, `POST /api/mode`, both UIs' mode chips and the `crew mode` command move together |
| `crew.json` fields or limits | [crew-json](../objects/config/crew-json.md), [doctor-and-init](../processes/doctor-and-init.md) | loader, init (writer), example file and UI config display |
| the HTTP API or the page | [ui-server](../objects/ui/ui-server.md), [desktop-shell](../objects/ui/desktop-shell.md) | page expectations, the `--json` line contract, `test/server.test.ts` |
| the desktop shell | [desktop-shell](../objects/ui/desktop-shell.md) | compiles the `src/cli.ts` path into the Rust binary (`cli_path`); `--json` contract is shared with the server |
| a CLI command (add/rename/flags) | [run](../objects/runs/run.md), [ui-server](../objects/ui/ui-server.md) | HELP text, README, `desktop/src/server.rs`'s compile-time `src/cli.ts` path, npm scripts |

## What points INTO this tree from outside

Nothing inside the repo names these consumers; they break silently:

- `package.json` `bin` (`crew` on PATH via `npm link`) and the `doctor`/`desktop` scripts — `package.json:7`.
- `.github/workflows/test.yml` — CI runs `npm test` on Node 24 and 26.
- `desktop/src/server.rs` embeds `../src/cli.ts` at compile time (`cli_path`, `desktop/src/server.rs:80`): moving `src/cli.ts` requires rebuilding the desktop shell (and breaks it until then).
- Every **target repo** holds `crew.json` + `.crew/` (db, runs, turns): a schema or protocol change travels there, and old `.crew/crew.db` files from 0.1 are refused by design (see [store](../objects/board/store.md)).

## Check

A row is done when the named cards have been read and their **Hits** lists walked; then `npm test` from the repo root.
