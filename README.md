# buzon

A team of local AI coding agents that work in parallel in the same repository and talk to each other through a mailbox.

`buzon` does not call any model API. It drives the agent CLIs you already have installed and signed in — Claude Code, Antigravity, Codex, Ollama — so it spends **your** subscriptions, not tokens bought through a reseller.

```
$ buzon up "Add rate limiting to the API and cover it with tests"

leader      planning…
claude      round 1…
agy         round 1…
agy         → claude: the limiter lives in src/api/limit.ts, tests in test/limit.test.js
claude      round 2…
claude      verified: 12 tests pass

run:    2026-12-13_04-31-08
report: .buzon/runs/2026-12-13_04-31-08/report.md
tasks:  2/2 done
mail:   3 messages
```

## Why

Existing tools cover three different shapes:

| Shape | Examples | What you get |
|---|---|---|
| Parallel sessions | T3 Code, Vibe Kanban, claude-squad | One session per agent; a human moves work between them |
| Managed teams | AionUi, Paperclip | A leader delegates, agents share a board and a mailbox |
| Councils | llm-council, claude-council | The same question to several models, then a synthesis |

`buzon` is the third shape as a **standalone CLI**: no desktop app, no Claude Code plugin, no OpenRouter key, no dependency at all beyond Node. Any agent you can run from a shell becomes a team member, and members can message each other instead of only reporting upward.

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

1. `buzon` writes a run under `.buzon/runs/<id>/` and opens a SQLite database at `.buzon/buzon.db`.
2. The **leader** gets your goal and turns it into tasks on the board, one per teammate, with non-overlapping files.
3. **Rounds**: every teammate with open tasks or unread mail gets one turn, all in parallel. Each turn is a fresh process (`claude -p …`, `agy --print …`) with a prompt built from the goal, the board and its inbox.
4. Teammates cannot call back into the program, so replies carry a small protocol block at the end:

   ````text
   ```buzon
   msg claude: the retry guard is in src/pay.ts, the 402 case is covered
   task 2 done: added the guard and one test
   done: nothing left on my side
   ```
   ````

   `buzon` parses that block, stores the messages, closes the tasks and marks the mail as read.
5. When rounds end, the leader reads the board, the mailbox and the repository itself, and writes `report.md`.

Everything is stored as plain files and one SQLite database: `buzon log <run>` shows every prompt and every reply.

## Configuration

`buzon.json` in the project root:

```json
{
  "leader": "claude",
  "members": [
    { "name": "claude", "provider": "claude", "role": "leader: plans, verifies, reports", "permission": "full" },
    { "name": "agy", "provider": "agy", "model": "gemini-4-hydrogen-medium", "role": "implementation", "permission": "full" },
    { "name": "local", "provider": "ollama", "model": "qwen3:4b", "role": "tests" }
  ],
  "limits": { "maxTurns": 3, "timeoutSeconds": 900 }
}
```

| Provider | Binary | Notes |
|---|---|---|
| `claude` | `claude` | `permission: "edits"` uses `--permission-mode acceptEdits` (writes files, cannot run commands); `"full"` adds `--dangerously-skip-permissions` |
| `agy` | `agy` | Antigravity, `--mode accept-edits`; `model` takes the ids from `agy models` |
| `codex` | `codex` | Experimental: flag set not verified against every Codex version |
| `ollama` | `ollama` | Local model, no subscription |
| `custom` | — | Escape hatch: `"command": "my-agent --prompt {prompt}"` |

Members are just names: use the same provider twice with different roles if you want two seats on one subscription.

`permission` decides what a member can do:

| Value | What it allows | When to use it |
|---|---|---|
| `edits` (default) | Read the repo, write files | Cheap members, or when you review every diff anyway |
| `full` | Also run commands, so it can run the tests and verify its own work | The leader, and anyone whose task is "make the suite pass" |

A member with `edits` verifies by reading the code, and its report says so. That is by design: it keeps the default from running arbitrary commands.

## Safety

- Agents run in your working tree with file-edit permission. Two members editing the same file at the same time will fight, which is why the leader is told to hand out disjoint tasks — but the leader is a model, so check the diff.
- With `"permission": "full"` an agent can run any command in your shell. Use it on projects you would let a script touch, and read `.buzon/runs/<id>/turns/` afterwards.
- The prompts forbid history-rewriting git commands and pushes. That is a request, not a sandbox.
- `buzon up` asks for confirmation before spending quota; `--yes` skips it.
- Prompts and replies are stored in `.buzon/`, which you should add to `.gitignore`.

## Limits of the current version

- No worktrees: members share one working tree.
- No MCP: the mailbox is a prompt protocol, so it works with any CLI, but agents cannot read mail mid-turn.
- Rounds are synchronous: a teammate that keeps working does not wake the others until its turn ends.
- Token usage is not measured per provider; only turn counts and failures are recorded.

## Roadmap

- `--worktree`: one git worktree per member, merged by the leader.
- `buzon watch`: a live terminal board.
- Per-member budgets and a stop when a provider errors twice.
- MCP server mode so agents can read mail without ending their turn.
- A `council` subcommand that reuses the same seats for one question with peer review.

## License

MIT.
