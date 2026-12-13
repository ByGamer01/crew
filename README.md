# crew

**A crew of local coding agents. No captain.**

Every member reads the same repository, writes its own work on a shared board, claims what is free, closes only what it owns and messages whoever holds the part it needs. The program keeps the board and the mail, so nobody hands out work and nobody grades their own.

`crew` does not call any model API. It drives the agent CLIs you already have installed and signed in — Claude Code, Antigravity, Codex, Ollama — so it spends **your** subscriptions, not tokens bought through a reseller.

```
$ crew up "Make the tests pass and document divide()"

claude      round 0…   task add: fix add() in calc.js
agy         round 0…   task add: bring divide() in line with the test
claude      round 1…   claimed #1
agy         round 1…   claimed #2
agy         → claude #1: I touched calc.js too, rebase your edit
claude      round 2…   closed #1
agy         round 2…   closed #2

run:    2026-12-13_05-02-11
report: .crew/runs/2026-12-13_05-02-11/report.md
tasks:  2/2 closed · 2 round(s)
mail:   3 messages
spend:  $1.84 · 512.0k in (430.0k cached) / 3.1k out over 6 call(s)
```

## Why

There is no leader here. Every member reads the repository, writes work on the shared board, claims what it can do, closes it when it is done, and messages whoever owns the part it needs. The program itself is only the scrum master: it keeps the board, carries the mail, decides when the rounds stop and writes the report — so nobody grades their own work.

That is different from the other shapes in the market:

| Shape | Examples | Who decides the work |
|---|---|---|
| Parallel sessions | T3 Code, Vibe Kanban, claude-squad | You, by hand, per session |
| Leader and employees | AionUi, Paperclip | One model delegates to the rest |
| Councils | llm-council, claude-council | Nobody: they all answer the same question |
| **crew** | — | The peers, on a shared board |

## Install

Requires Node 24 or newer (it uses the built-in SQLite and TypeScript support, so there are no dependencies to install).

```bash
git clone https://github.com/ByGamer01/crew
cd crew
npm link          # puts `crew` on your PATH
```

Or run it without installing:

```bash
node /path/to/crew/src/cli.ts --help
```

## Sign in with your AIs

crew never holds a credential and never sees a token: each agent CLI keeps its own session, and crew only asks it who it is.

```bash
$ crew login
Your AIs
  ✓ claude     signed in you@example.com · max · expires 2027-01-01
  ✓ agy        signed in you@example.com
  · codex      not installed
  · ollama     local models, no account

$ crew login claude     # runs `claude auth login` in this terminal
$ crew logout claude    # and this one signs it out
```

In the app the same thing lives in the sidebar under **Your AIs**: a green dot means the CLI is signed in, an amber one means it is installed but not signed in, and clicking that row starts the sign-in. The CLI prints a URL and waits for the code, so the app shows its output and a box to paste it — the whole flow without opening a terminal.

Each probe is the CLI's own status command (`claude auth status`, `agy login --status`, `codex login status`), cached for a minute because the app polls once a second. A CLI that cannot answer is reported as *cannot tell*, never guessed.

## Quickstart

```bash
cd your-project
crew doctor                      # which agents can run here, and who they are signed in as
crew init                        # writes crew.json from what it found
crew up "Fix the failing tests"  # runs the team
crew status                      # board, members and mailbox
```

`crew up --dry-run` writes the exact prompts to `.crew/prompts.md` and calls nothing, so you can check what the agents would be told before spending quota.

## How it works

1. `crew` opens a run under `.crew/runs/<id>/` and a SQLite database at `.crew/crew.db`.
2. **Round 0, the board**: every member reads the repository and writes the work it is taking, with `task add:`. What a peer writes belongs to that peer; `task add unowned:` leaves work for whoever wants it. Nobody is told what to do first: the plan is what the team wrote.
3. **Working rounds**: every member with something to do or mail to read gets one turn, all in parallel. A turn is one CLI call (`claude -p …`, `agy --print …`) whose prompt carries the board, its own tasks and its inbox; the next turn of the same member *continues the same conversation* (`--resume`, `--conversation`), so it does not re-read the repository from scratch.
4. Members cannot call back into the program, so replies end with a protocol block:

   ````text
   ```crew
   task claim 3
   task done 3: added the guard in src/pay.ts and covered it
   msg bruno #3: reuse the guard, do not write a second one
   done: took the retry guard, docs still free
   ```
   ````

   `crew` parses it, applies the claims, closes tasks, files messages under their task and marks read mail.
5. **The end** is not a speech: the program writes `report.md` with the board, every message and the `git status`/`git diff --stat` of the working tree. Nothing is summarised by a model that could flatter itself.
6. `crew log <run-id>` prints every prompt and every reply, and `crew status` shows the board and the mailbox at any time.

### Modes: plan, then work

A run has a mode, and the human owns the switch. The goal is not a command the peers obey blindly — it is a brief they can be asked to think about first.

- **`plan`** — the council: peers read the repository, propose the work as `task add unowned:` and debate each other's takes in the mailbox: their own approach, the risks, what the others are getting wrong. Nobody claims, nobody closes, nobody edits a file.
- **`work`** — the crew: peers claim the board, execute and close. This is the default and the shape described above.

Switching is live and keeps the session: the same peers, the same conversations, the next round just asks for the other thing.

```bash
crew up "Rebuild the auth flow" --mode plan     # start in planning
crew mode work                                 # switch the latest run
crew mode plan <run-id>                        # or name the run
```

The app has the same switch: a mode chip in the top bar (click to flip the selected run) and a Plan/Work selector next to the composer.

### Worktrees

By default every peer works in your checkout, so they see each other's files as they go. When the work is risky, give each one a copy:

```json
{ "worktrees": true }
```

or `crew up "..." --worktrees`. Each member gets `.crew/worktrees/<run>/<member>` and a branch `crew/<run>/<member>` cut from the current commit. At the end of the run the program commits whatever they left and the report lists every branch with its diff. Merge them with:

```
$ crew land            # one merge per branch, conflicts reported, tree left usable
$ crew land --clean    # and remove the worktrees that landed
```

Landing is one branch at a time: if a conflict stops one, the others still go in and you can retry after fixing.

### What a run costs

Agents are billed per token, so `crew` treats tokens as a first-class number:

- **Sessions are reused.** `claude` and `agy` hand back a conversation id and `crew` passes it on the next turn. Re-reading the repo and the rules from zero every round is the most expensive thing a multi-agent loop can do.
- **The rules ride once.** The protocol block and its rules go in the first prompt of a member; a resumed session already has them, so later prompts are just what changed.
- **Only what changed is repeated.** The recap of "what the others did" carries only the peers whose summary changed since that member last read it.
- **Every call is priced.** `claude` reports its own cost, `agy` reports tokens, and the run stores both per call, per member. `crew status`, the report and the app show the total.
- **The board does not grow forever.** Open tasks are always in the prompt; closed ones fold to the last eight, with the ids of the rest on one line.
- **Effort is a per-member dial.** `"effort": "low"` for the seat doing small edits, `"high"` for the one on the hard task: claude takes `low…max`, agy `none…max`.
- **A cap stops the run.** `limits.maxUsd` in `crew.json`, or `--budget <usd>` on the command line. The check happens *before* each call, priced with what that member's last call cost, so a $5 cap does not end at $6.50; the first call of a member has no history and always runs. The report says when a run stopped on the budget instead of on an empty board.

```
$ crew up "Fix the failing tests" --budget 2
claude     round 0…
claude     $0.99 · 514.3k in (439.6k cached) / 946 out
! budget of $2.00 reached; no new calls
```

`maxTurns` is the other half of the same idea: a team that answers itself forever is a team that spends forever, so rounds exist to move the board, not to talk. A peer that ignores the protocol is not called again.

Providers that do not price their calls (`agy`, `codex`, `ollama`) still report tokens; the dollar figure is then the sum of the calls that did, so treat it as a floor.

What crew does **not** do is shrink what the agent reads inside its own loop: logs, diffs, tool output. That belongs to whatever sits between the CLI and the provider, and [caveman](https://github.com/JuliusBrussee/caveman) does exactly that (Apache-2.0, a local proxy with a skill per agent). Install it and crew's calls get those savings for free — `crew doctor` says so when it finds the binary. No code was copied; the two ideas taken from it are the folded board and the reusable script under `.crew/blocks/`.

### What everyone sees

Before each turn a peer gets, besides the board and its inbox, one line per teammate saying what that teammate did on its last turn. That is the difference between a pile of parallel sessions and a crew: nobody needs to ask "what are you doing", it is already in the prompt.

### Asking you

Peers can address the human with `msg human: <question>`. Those messages do not wake anybody; they surface as **Needs you** in the app and in `crew status`, and you answer with `crew say <member> "..."` or from the app. Your answer lands in that peer's mailbox and it reads it on its next turn, like any other message:

```
$ crew say ana "keep add() in m.js"
✓ message for ana queued in 2026-12-13_05-31-51
```


Claims are first-come, first-served: two peers racing for the same task is normal, and the one that loses sees the new owner on the next round's board.

## From your own assistant

`crew mcp` serves the same board and mailbox over the [Model Context Protocol](https://modelcontextprotocol.io) on stdin/stdout, so the assistant you already use can look at the team and leave a note for a peer:

```bash
cd ~/your-project
claude mcp add crew -- node /path/to/crew/src/cli.ts mcp
```

Six tools: `crew_members` (who is in `crew.json`), `crew_status`, `crew_board`, `crew_mail`, `crew_say` and `crew_report`. Asking for one of them costs no model quota: it reads `.crew/crew.db`. It is one file and the standard library, the same shape [Strata](https://github.com/Niko1221/Strata) gives its own MCP server.

## The app

```bash
crew desktop       # the app in its own window
crew ui            # the same app in the browser, http://127.0.0.1:4321
```

A local app with a run list down the left (search, the repo each run belongs to, when it last moved), the conversation with the crew in the middle — your turns in bubbles, what the crew tells you as plain answers, and the peer-to-peer traffic folded into a **Thinking** block — a box underneath to start the next run, and a pane on the right with the board (unclaimed, in progress, done), the **Needs you** questions, the report and the working-tree diff. **Your AIs** shows who each CLI is signed in as, with a Sign in button that drives the CLI's own login and takes the pasted code. The browser UI is one HTML file with no build step; the desktop window is a native GPUI app whose layout follows [T3 Code](https://github.com/pingdotgg/t3code) (see below). Both carry **Your AIs**: who each CLI is signed in as, a Sign in button that drives the CLI's own login, and the box where you paste the code it prints. In the window it lives where T3 puts it, in **Settings** (the gear, bottom left) under Providers, with General, Projects and About next to it; the browser keeps its own panel. crew stores no credential either way.

The app and the CLI share `.crew/crew.db`, so a run started in the terminal shows up in the app while it happens, and a run started in the app appears in `crew status`.

| Option | What it does |
|---|---|
| `--port <n>` | Port to listen on (default 4321) |
| `--no-open` | Do not open the browser |

It binds to `127.0.0.1` only: nothing leaves the machine.

`crew desktop` is the app: a native window, not a browser in disguise. The shell is a small Rust binary (`desktop/`, built on [GPUI](https://github.com/zed-industries/zed) — Zed's GPU-accelerated UI framework) that spawns the same server as a child process on a free port and draws the app itself: no webview, no HTML, no Chromium. Closing the window kills the server. Its layout follows [T3 Code](https://github.com/pingdotgg/t3code)'s desktop app (MIT): the sidebar runs to the top edge, the conversation has its own header, and the composer sits inside the conversation column.

### One window, three systems

The same `desktop/src/main.rs` is the app on **macOS** (Metal), **Windows** (DirectX) and **Linux** (wgpu over Wayland or X11). CI builds and starts it on all three — [`.github/workflows/desktop.yml`](.github/workflows/desktop.yml) — and keeps each binary as an artifact, so a build that breaks one of them is caught without a machine for it.

**Linux**, the system most people run:

```bash
sudo apt-get install -y build-essential clang cmake pkg-config libssl-dev \
  libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libx11-xcb-dev \
  libxcb1-dev libxcb-randr0-dev libxcb-shape0-dev libxcb-xfixes0-dev \
  libxcb-composite0-dev libxcursor-dev libxrandr-dev libxi-dev libx11-dev \
  libfontconfig1-dev libasound2-dev libvulkan-dev libgbm-dev libzstd-dev
cargo build --release --manifest-path desktop/Cargo.toml
scripts/install-linux-desktop.sh      # binary, menu entry and icon
```

On Fedora the same packages are `libxkbcommon-devel wayland-devel libxcb-devel
xcb-util-cursor-devel libXcursor-devel libXrandr-devel libXi-devel
fontconfig-devel alsa-lib-devel vulkan-loader-devel mesa-libgbm-devel
libzstd-devel openssl-devel clang cmake`. Then `crew desktop /path/to/repo`, or
from the applications menu. Wayland and X11 both work; GPUI picks whichever the
session offers.

**Windows**: MSVC build tools and Rust (`rustup` follows `desktop/rust-toolchain.toml`), then

```powershell
cargo build --release --manifest-path desktop/Cargo.toml
node src/cli.ts desktop C:\path\to\repo
```

The binary is `desktop\target\release\crew-desktop.exe`. Windows keeps its own
title bar, so the app does not draw one.

**macOS**: Xcode with the Metal toolchain (`xcodebuild -downloadComponent MetalToolchain`, about 840 MB), then

```bash
cargo build --release --manifest-path desktop/Cargo.toml
crew desktop /path/to/repo
npm run desktop:bundle    # wraps it as desktop/app/Crew.app
```

Or open the window from a shell that never activates the app: AppKit can leave its
open animation at thumbnail size, and the first frame forces the real size back.
`CREW_REPO=/path/to/repo` names the project when argv is empty (Finder, `open -n`).

The browser stays as the fallback: `crew ui` serves the same board for a machine
with no display, or to look at a run from another computer on your tailnet.

## Checks

```bash
npm test           # 67 tests: protocol, store, run loop, auth, MCP, server, worktrees
npm run ui:audit   # contrast and motion budgets of the web app; no browser needed
```

`ui:audit` measures the pairs the stylesheet actually paints — text colour against the background of the same rule, `var(--token)` resolved first — and fails under WCAG AA, which is how the muted grey on a dark input gets caught. It also fails a transition over 600 ms, an animation over 3 s, or a loop with nothing honouring `prefers-reduced-motion`.

## Configuration

`crew.json` in the project root:

```json
{
  "members": [
    { "name": "claude", "provider": "claude", "role": "implementation", "permission": "full" },
    { "name": "agy", "provider": "agy", "model": "gemini-4-hydrogen-medium", "role": "tests and docs" },
    { "name": "local", "provider": "ollama", "model": "qwen3:4b", "role": "small refactors" }
  ],
  "limits": { "maxTurns": 4, "timeoutSeconds": 900, "maxUsd": 5 }
}
```

| Provider | Binary | Notes |
|---|---|---|
| `claude` | `claude` | `permission: "edits"` uses `--permission-mode acceptEdits` (writes files, cannot run commands); `"full"` adds `--dangerously-skip-permissions` |
| `agy` | `agy` | Antigravity; `model` takes the ids from `agy models` |
| `codex` | `codex` | Experimental: flag set not verified against every Codex version |
| `ollama` | `ollama` | Local model, no subscription |
| `custom` | — | Escape hatch: `"command": "my-agent --prompt {prompt}"` |

Members are just names: use the same provider twice with different roles if you want two seats on one subscription. `role` is a speciality, never an authority. `effort` is optional and lowers the bill on easy seats: claude accepts `low, medium, high, xhigh, max`, agy also `none`; anything else is refused before a call is made.

`env` gives one member its own environment, merged over yours. That is all it takes to point a CLI at a model running on this machine:

```json
{ "name": "local", "provider": "claude", "role": "small refactors", "effort": "low",
  "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8080", "ANTHROPIC_AUTH_TOKEN": "local" } }
```

Any server that speaks the CLI's protocol works. [Strata](https://github.com/Niko1221/Strata) (MIT) serves Anthropic Messages and OpenAI on `127.0.0.1:8080` from a local model, so that seat runs on your own graphics card and costs nothing; llama.cpp's server does the same for the OpenAI side. The CLI keeps doing the talking, so sessions, retries and parsing do not change.

`permission` decides what a member can do:

| Value | What it allows | When to use it |
|---|---|---|
| `edits` (default) | Read the repo, write files | Cheap members, or when you review every diff anyway |
| `full` | Also run commands, so it can run the tests and verify its own work | Anyone whose task is "make the suite pass" |

## Safety

- Agents run in your working tree with file-edit permission. Two members editing the same file at the same time will fight, which is why they are told to split by file and to say so when they overlap — but they are models, so read the diff.
- With `"permission": "full"` an agent can run any command in your shell. Use it on projects you would let a script touch, and read `.crew/runs/<id>/turns/` afterwards.
- The prompts forbid history-rewriting git commands and pushes. That is a request, not a sandbox.
- `crew up` asks for confirmation before spending quota; `--yes` skips it.
- `.crew/` holds prompts and replies; add it to `.gitignore`.

## Limits of the current version

- The mailbox is a prompt protocol: `msg` (and `crew mcp`'s `crew_say`) is read at the start of the next turn, never mid-turn.
- Rounds are synchronous: a fast peer waits for the slow one before the next round.
- With worktrees on, peers cannot see each other's edits while they work; the recap tells them what changed, not how it looks.
- Only `claude` prices its own calls; for the rest you get tokens, not dollars.
- The budget prices a call with the member's last one, so a member whose cost jumps (a bigger task, a longer context) can still cross it by the difference.
- The board is flat: no epics, no dependencies between tasks.

## Roadmap

- `crew watch`: a live terminal board.
- Task dependencies (`task add after #2`).
- Per-member budgets, and a stop when a provider errors twice.
- Cache-aware prompt ordering (stable text first) so repeated providers get cache hits too.
- MCP server mode so peers can read mail mid-turn.
- `crew council`: the same seats, one question, anonymous peer review.

## Credits

Four ideas come from [Orca](https://github.com/stablyai/orca) (MIT): *needs you* attention for a peer blocked on a human, reviewing the diff inside the app, worktrees per worker, and showing each agent what the others are doing. No code was copied.

## License

MIT.
