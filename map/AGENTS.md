---
title: crew — System map
scope: /mnt/sata/Projects/crew
mapped: 2026-12-13
commit: 1b61128 (main)
---

# crew — System map

A walkable graph of this repository: what the nouns are (board, mail, protocol, providers, runs, UI), how they move (the processes), and what else moves if you touch one. The code stays the source of truth; every card cites it as `path:line` against the commit above.

## Where things live

| Shelf | What it holds |
|---|---|
| `objects/<cluster>/` | noun cards, one per thing that exists; `_index.md` in each cluster is generated |
| `processes/` | verb cards: movements that actually run |
| `effects/` | the change-impact index: "I am changing X, open these cards" |
| `_meta/schema.md` | node types, card rules, the universes |
| `_templates/` | blank `object.md` / `process.md` cards |
| `_tools/` | `index.py` regenerates `_index.md`; `links.py` checks every link resolves |

## Route by question

| If you ask | Open |
|---|---|
| "What is X?" (a task, a member, the db, a run…) | the card in `objects/` named after it |
| "How does a run actually work?" | [run-round](processes/run-round.md) |
| "I am changing X — what does it hit?" | [effects/CONTEXT.md](effects/CONTEXT.md) |
| "Which agent CLIs can it drive?" | [provider](objects/providers/provider.md) |

## Colliding names (read this before any card)

- **member** — the `crew.json` entry (`MemberConfig`) and the `members` table row are the same noun in two homes.
- **done** — a directive line (`done:`), a task `status`, and a run `status` in `runs`. The directive is parsed and then ignored by the loop.
- **run** — the `runs` table row, the run loop in `src/run.ts`, and the folder `.crew/runs/<id>/`.
- **ui** — `src/ui.ts` is terminal paint; the app is the native window `desktop/src/main.rs`, fed by the local API in `src/server.ts`. Never confuse them.
- **report** — the file `report.md`, the `crew report` command, and `buildReport()`.

## The rules

- Load one card plus its citations, never the whole shelf.
- A card marked `status: verified` carries a date, a commit and citations; distrust anything else.
- After editing the subject tree, refresh the affected card the same day, or mark it `stale`.
