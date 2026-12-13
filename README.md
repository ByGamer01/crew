# buzon

A team of local AI coding agents that work as equals in the same repository and talk to each other through a mailbox.

`buzon` does not call any model API. It drives the agent CLIs you already have installed and signed in — Claude Code, Antigravity, Codex, Ollama — so it spends **your** subscriptions, not tokens bought through a reseller.

```
$ buzon up "Make the tests pass and document divide()"

claude      round 0…   task add: fix add() in calc.js
agy         round 0…   task add: bring divide() in line with the test
claude      round 1…   claimed #1
agy         round 1…   claimed #2
agy         → claude #1: I touched calc.js too, rebase your edit
claude      round 2…   closed #1
agy         round 2…   closed #2

run:    2026-12-13_05-02-11
report: .buzon/runs/2026-12-13_05-02-11/report.md
tasks:  2/2 closed · 2 round(s)
mail:   3 messages
```

## Why

There is no leader here. Every member reads the repository, writes work on the shared board, claims what it can do, closes it when it is done, and messages whoever owns the part it needs. The program itself is only the scrum master: it keeps the board, carries the mail, decides when the rounds stop and writes the report — so nobody grades their own work.

That is different from the other shapes in the market:

| Shape | Examples | Who decides the work |
|---|---|---|
| Parallel sessions | T3 Code, Vibe Kanban, claude-squad | You, by hand, per session |
| Leader and employees | AionUi, Paperclip | One model delegates to the rest |
| Councils | llm-council, claude-council | Nobody: they all answer the same question |
| **buzon** | — | The peers, on a shared board |

## Install

Requires Node 24 or newer (it uses the built-in SQLite and TypeScript support, so there are no dependencies to install).

```bash
git clone https://github.com/<you>/buzon
cd buzon
npm link          # puts `buzon` on your PATH
```

Or run it without installing:

```bash
node /path/to/buzon/src/cli.ts --help
```

## Quickstart

```bash
cd your-project
buzon doctor                      # which agents can run here
buzon init                        # writes buzon.json from what it found
buzon up "Fix the failing tests"  # runs the team
buzon status                      # board, members and mailbox
```

`buzon up --dry-run` writes the exact prompts to `.buzon/prompts.md` and calls nothing, so you can check what the agents would be told before spending quota.

## How it works

1. `buzon` opens a run under `.buzon/runs/<id>/` and a SQLite database at `.buzon/buzon.db`.
2. **Round 0, the board**: every member reads the repository and writes the work it is taking, with `task add:`. What a peer writes belongs to that peer; `task add unowned:` leaves work for whoever wants it. Nobody is told what to do first: the plan is what the team wrote.
3. **Working rounds**: every member with something to do or mail to read gets one turn, all in parallel. Each turn is a fresh process (`claude -p …`, `agy --print …`) whose prompt carries the whole board, its own tasks and its inbox.
4. Members cannot call back into the program, so replies end with a protocol block:

   ````text
   ```buzon
   task claim 3
   task done 3: added the guard in src/pay.ts and covered it
   msg bruno #3: reuse the guard, do not write a second one
   done: took the retry guard, docs still free
   ```
   ````

   `buzon` parses it, applies the claims, closes tasks, files messages under their task and marks read mail.
5. **The end** is not a speech: the program writes `report.md` with the board, every message and the `git status`/`git diff --stat` of the working tree. Nothing is summarised by a model that could flatter itself.
6. `buzon log <run-id>` prints every prompt and every reply, and `buzon status` shows the board and the mailbox at any time.

Claims are first-come, first-served: two peers racing for the same task is normal, and the one that loses sees the new owner on the next round's board.

## Configuration

`buzon.json` in the project root:

```json
{
  "members": [
    { "name": "claude", "provider": "claude", "role": "implementation", "permission": "full" },
    { "name": "agy", "provider": "agy", "model": "gemini-4-hydrogen-medium", "role": "tests and docs" },
    { "name": "local", "provider": "ollama", "model": "qwen3:4b", "role": "small refactors" }
  ],
  "limits": { "maxTurns": 4, "timeoutSeconds": 900 }
}
```

| Provider | Binary | Notes |
|---|---|---|
| `claude` | `claude` | `permission: "edits"` uses `--permission-mode acceptEdits` (writes files, cannot run commands); `"full"` adds `--dangerously-skip-permissions` |
| `agy` | `agy` | Antigravity; `model` takes the ids from `agy models` |
| `codex` | `codex` | Experimental: flag set not verified against every Codex version |
| `ollama` | `ollama` | Local model, no subscription |
| `custom` | — | Escape hatch: `"command": "my-agent --prompt {prompt}"` |

Members are just names: use the same provider twice with different roles if you want two seats on one subscription. `role` is a speciality, never an authority.

`permission` decides what a member can do:

| Value | What it allows | When to use it |
|---|---|---|
| `edits` (default) | Read the repo, write files | Cheap members, or when you review every diff anyway |
| `full` | Also run commands, so it can run the tests and verify its own work | Anyone whose task is "make the suite pass" |

## Safety

- Agents run in your working tree with file-edit permission. Two members editing the same file at the same time will fight, which is why they are told to split by file and to say so when they overlap — but they are models, so read the diff.
- With `"permission": "full"` an agent can run any command in your shell. Use it on projects you would let a script touch, and read `.buzon/runs/<id>/turns/` afterwards.
- The prompts forbid history-rewriting git commands and pushes. That is a request, not a sandbox.
- `buzon up` asks for confirmation before spending quota; `--yes` skips it.
- `.buzon/` holds prompts and replies; add it to `.gitignore`.

## Limits of the current version

- No worktrees: members share one working tree.
- No MCP: the mailbox is a prompt protocol, so `msg` is read at the start of the next turn, never mid-turn.
- Rounds are synchronous: a fast peer waits for the slow one before the next round.
- No token accounting per provider; only turns and failures are stored.
- The board is flat: no epics, no dependencies between tasks.

## Roadmap

- `--worktree`: one git worktree per member, merged by whoever closes the last task.
- `buzon watch`: a live terminal board.
- Task dependencies (`task add after #2`).
- Per-member budgets and a stop when a provider errors twice.
- MCP server mode so peers can read mail mid-turn.
- `buzon council`: the same seats, one question, anonymous peer review.

## License

MIT.
