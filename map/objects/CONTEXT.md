---
title: Object cards — the nouns of crew
---

# Objects

One card per noun, clustered by the question an editor asks. The code owns the facts; the cards cite them.

| Cluster | Question it answers | Cards |
|---|---|---|
| [board/](board/) | "what is on the board and who owns it?" | task, member, store, turn |
| [mail/](mail/) | "how do peers message each other?" | message |
| [protocol/](protocol/) | "how does an agent talk to crew?" | directive, peer-prompt |
| [providers/](providers/) | "how does crew call an agent?" | provider |
| [config/](config/) | "what is crew.json?" | crew-json |
| [runs/](runs/) | "what does a run leave on disk?" | run |
| [ui/](ui/) | "what is the local app?" | ui-server, desktop-shell |

## Inputs

- Reference: [../_meta/schema.md](../_meta/schema.md) for card rules; [../AGENTS.md](../AGENTS.md) for collisions.
- Working: the cards themselves, one at a time.

## Check

A card is done when every claim carries a `path:line` citation that resolves, and `links.py` passes from the repo root.
