---
title: How to walk the crew map
---

# How to walk the map

The subject tree (`src/`, `desktop/`, `test/`) is live code; this map is its index. You read a card when a question names a noun or a change; you never need the whole shelf.

## The universes

| Universe | Meaning |
|---|---|
| **live** | In force. Implement and cite against these. |
| **leftover** | Still present, not the main path. Touch only if that path is in scope. |
| **ghost** | Named or filed, not wired. Do not implement against it. |

Known placements: the `leader` field in old `crew.json` files is leftover (warned, ignored — `src/config.ts:44`); the v0.1 database shape is ghost (refused at open — `src/db.ts:95`).

## Reading order

1. Start at [AGENTS.md](AGENTS.md); pick the card your question names.
2. Open that card alone. Follow its citations into the code before believing it.
3. Before any change, open [effects/CONTEXT.md](effects/CONTEXT.md).

## Card rules

- Frontmatter: `type` (object|process), `cluster`, `universe`, `status` (stub|verified|stale), `entity` (the owning file), and for processes `consumes`/`produces`.
- `status: verified` requires a date, a commit and citations. Anything load-bearing gets re-verified, not copied.
- Citations are `path:line` relative to the repo root and must resolve; run `python3 -I _tools/links.py map` from the repo root to check.

## Keeping it true

- The map never becomes a second spec: if a card and the code disagree, the code wins and the card is fixed.
- Regenerate indexes after card edits: `python3 -I _tools/index.py map/objects/<cluster>`.
- New nouns get a card copied from `_templates/object.md`, in the cluster an editor would search first.
