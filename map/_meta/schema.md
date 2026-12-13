---
title: Node types and card rules for the crew map
---

# Schema

Two node types, closed set. Anything that is not a noun (a thing that exists) or a verb (a movement that runs) does not get a card.

## Object card (`_templates/object.md`)

A noun: a table, a file artifact, a type, a module. Required frontmatter: `type: object`, `cluster`, `universe` (live|leftover|ghost), `status` (stub|verified|stale), `entity` (path of the owning file). Required sections, in order:

1. `#` heading and one sentence (product word and code name if they differ)
2. `## Why this shape`
3. `## Shape` with `path:line` citations
4. `## Connected to` (owns / owned-by / joins / looks-like-but-is-not)
5. `## If you change this` — **Hits** / **Does not hit**, first-order only
6. `## Surfaces` — who reads/writes: agents, the CLI, the web UI, people
7. `## See` — the source file, at most one as-built page

## Process card (`_templates/process.md`)

A verb that actually runs: `type: process`, `consumes` / `produces` as links to object cards. Sections: one sentence; `## Input → Movement → Output`; `## Why this shape`; `## Steps` numbered with citations; `## If you change this`; `## Surfaces`; `## See`.

## Universes and status

- `universe: live|leftover|ghost` — see [../CONTEXT.md](../CONTEXT.md).
- `status: verified` only with frontmatter or a line carrying date + commit + citations.
- Stale cards stay (`status: stale`); wrong cards are fixed the same day they are found.

## Clusters (closed set)

`board` (the shared task board and its store) · `mail` · `protocol` · `providers` (calling out) · `config` (crew.json) · `runs` (run artifacts) · `ui` (the local app). A new cluster needs a reason written here.

## Indexes

Each cluster's `_index.md` is generated: `python3 -I _tools/index.py map/objects/<cluster>`. Never hand-edit.
