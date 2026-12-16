# crew

**Your coding agents, in one group chat: as equals, under a lead, or as a relay.**

![A run: claude fixes the bug and hands agy the tests and the README, then crew runs the check](docs/chat.png)

crew puts the agent CLIs you already pay for (Claude Code, Antigravity, Codex, OpenCode, Hermes, OpenClaw, Copilot, Qwen, Kimi, Mistral Vibe, Ollama and more) in one chat on one repository. You write the goal and choose how they organise: as equals who split the work themselves, under one of them who hands it out and reviews it (Claude giving tasks to Gemini and Codex), or as a relay where each one hands over to the next. They read the code, work on a shared board, tell each other what they changed, and ask you when only you can decide. You can talk to all of them, or to one with `@name`, and pick a finished chat up again where it stopped.

crew never calls a model API. It runs the CLIs on your machine, signed in as you, so it spends **your** subscriptions, not tokens bought through a reseller.

## Why

Most multi-agent tools pick one of three shapes:

| Shape | Examples | Who decides the work |
|---|---|---|
| Parallel sessions | T3 Code, Vibe Kanban, claude-squad | You, by hand, per session |
| Leader and employees | AionUi, Paperclip | One model delegates to the rest |
| Councils | llm-council, claude-council | Nobody: they all answer the same question |
| **crew** | | You choose: the peers, a lead, or a relay, on one shared board |

A real dev team does not work one way. Sometimes nobody hands out tickets: everyone looks at the problem, says what they will take, does it, and tells the person whose code they touched. Sometimes one senior splits the work and reviews it. Sometimes the work passes from design to build to review. crew is all three, with the same board, mail and agents:

- **Peers by default, a lead when you want one.** In a peer run every member adds work, claims it and closes only what it owns. In a lead run one member hands the work out with `task add for codex: ...`, gets every result back in its own conversation, and asks for fixes. A `role` is a speciality, never an authority.
- **The program is only the scrum master.** It keeps the board and the mail, decides when the rounds stop, and writes the report. No model summarises the run, so nobody grades their own work.
- **You stay in charge.** You set the goal, switch between planning and working, answer questions, and read the diff before anything lands.
- **Local and yours.** Your CLIs, your accounts, your machine. The only thing that listens is a server on `127.0.0.1`, for the window.

## The app

![A new chat: pick which AIs work on it and how hard each one thinks](docs/new-chat.png)

A native desktop window (Rust and [GPUI](https://github.com/zed-industries/zed), no webview), laid out like [T3 Code](https://github.com/pingdotgg/t3code):

- **The chat.** Your goal on the right. Every AI on the left under its own name and icon: what it did each round, what it tells a teammate (`claude → codex #2`) and, highlighted, what it asks you.
- **The crew button.** Under the box, where T3 Code picks a model. Tick which AIs join the run (all by default) and set each one's effort. Any other CLI you have installed is one click away under *Add to the crew*. **Plan** starts the run as a debate instead of straight into work.
- **The flow button**, next to it: *Peers*, *Lead: claude* (or any member), or *Relay* in the crew's order.
- **The chat is a session.** While they work, the box talks to them: plain text goes to everyone, `@gemini ...` to one of them. When they are done, writing in the same chat wakes them again with the same board and the same CLI conversations; a new chat starts from scratch. What they did and told each other folds into one *worked · N steps* row; questions for you stay in view.
- **The header** says how the chat is run (`lead: claude`, `agy → claude`), what it cost, and, with a `check` in crew.json, whether the last run of it passed.
- **The side panel.** The board (unclaimed, in progress, done) and the working-tree diff.
- **Under the box:** the folder, the git branch, and what the crew may do (*Edits only* or *Full access*).
- **Providers** (the gear) lists every agent CLI crew knows: installed or not (and how to install it), signed in as whom, on which plan. **Sign in** runs the CLI's own login. For Claude Code and Antigravity the window shows its output, opens the link in your browser and has a box for the code; CLIs whose login is a menu or a hidden key prompt get a terminal window. **Add your own** turns any CLI that takes a prompt into a provider.

![The crew at work: two tasks done, agy still on the third](docs/working.png)

The app and the CLI share `.crew/crew.db`, so a run started in the terminal shows up in the window while it happens, and the other way round. Closing the window stops its server and every agent that server started.

## Install

You need Node 24 or newer (crew uses its built-in SQLite and TypeScript support, so there is nothing to `npm install`) and Rust for the window.

```bash
git clone https://github.com/ByGamer01/crew
cd crew
npm link                                                  # puts `crew` on your PATH
cargo build --release --manifest-path desktop/Cargo.toml  # the window
```

<details>
<summary>What each system needs to build the window</summary>

**macOS**: Xcode with the Metal toolchain (`xcodebuild -downloadComponent MetalToolchain`). `npm run desktop:bundle` wraps the binary as `desktop/app/Crew.app`.

**Windows**: MSVC build tools and Rust (`rustup` follows `desktop/rust-toolchain.toml`).

**Linux** (Wayland or X11):

```bash
sudo apt-get install -y build-essential clang cmake pkg-config libssl-dev \
  libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libx11-xcb-dev \
  libxcb1-dev libxcb-randr0-dev libxcb-shape0-dev libxcb-xfixes0-dev \
  libxcb-composite0-dev libxcursor-dev libxrandr-dev libxi-dev libx11-dev \
  libfontconfig1-dev libasound2-dev libvulkan-dev libgbm-dev libzstd-dev
scripts/install-linux-desktop.sh      # binary, menu entry and icon
```

On Fedora: `libxkbcommon-devel wayland-devel libxcb-devel xcb-util-cursor-devel libXcursor-devel libXrandr-devel libXi-devel fontconfig-devel alsa-lib-devel vulkan-loader-devel mesa-libgbm-devel libzstd-devel openssl-devel clang cmake`.

CI builds and starts the window on all three systems ([`.github/workflows/desktop.yml`](.github/workflows/desktop.yml)).
</details>

## Use it

```bash
cd your-project
crew doctor    # which agent CLIs are installed here, and who they are signed in as
crew init      # writes crew.json from what it found
crew ui        # opens the window on this folder
```

Or stay in the terminal:

```bash
crew up "Make the tests pass and document divide()"
crew up "Add rate limiting" --lead claude           # claude hands the work out and reviews it
crew up "Ship the export" --relay claude,agy,codex  # design, build, review, in that order
crew continue "Also log every retry"                # the same run, board and conversations
crew status                   # board, members and mailbox
crew say claude "keep add() in m.js"
crew log <run-id>             # every prompt and every reply
```

```
claude      round 0…   task add: fix add() in calc.js
agy         round 0…   task add: bring divide() in line with the test
claude      round 1…   claimed #1
agy         round 1…   claimed #2
agy         → claude #1: I touched calc.js too, rebase your edit
claude      round 2…   closed #1
agy         round 2…   closed #2

tasks:  2/2 closed · 2 round(s)
spend:  $1.84 · 512.0k in (430.0k cached) / 3.1k out over 6 call(s)
```

`crew up --dry-run` writes the exact prompts to `.crew/prompts.md` and calls nothing. `crew login` and `crew logout <cli>` do from the terminal what Providers does in the window.

### Recipes

**One model directs the others.** Claude plans, hands Gemini the code and Codex the tests, and reviews each result in its own conversation. With a `check`, crew runs the tests for them and sends the failures back.

```json
{
  "members": [
    { "name": "claude", "provider": "claude", "role": "lead and review" },
    { "name": "agy", "provider": "agy", "role": "implementation" },
    { "name": "codex", "provider": "codex", "role": "tests" }
  ],
  "flow": "lead",
  "lead": "claude",
  "check": "npm test"
}
```

A real run of this on a two-bug project (Claude leading Antigravity):

```
claude      round 0…   → agy: fix add() and make divide() throw on zero
agy         round 1…   closed #1
check       `node --test` passed after #1
claude      round 2…   reviewed: both fixes correct, goal met
spend:  $0.70 over 3 calls (2 Claude, 1 Antigravity)
```

**A pipeline.** `crew up "..." --relay agy,claude`: Antigravity builds, then Claude reviews and documents, each reading what the one before handed over.

**A quick second opinion mid-turn.** Any member can write `ask agy: should divide(1, 0) throw?`; Antigravity answers in its own conversation and the asker goes on in the same round with the answer.

**Keep going later.** Write into a finished chat (or `crew continue "..."`): the same board and the same CLI conversations pick it up; in a lead run, the lead gets it.

## How it works

1. **First look.** Every member reads the repository and writes the work it is taking (`task add:`), leaves work for anyone (`task add unowned:`), or hands it to a teammate (`task add for codex:`). Work that has to wait says so (`task add after #3:`): nobody claims it, and its owner is not woken for it, until #3 is closed. The plan is what the team wrote.
2. **Rounds.** Every member with something to do or mail to read gets one turn, all in parallel. A turn is one CLI call whose prompt carries the board, its own tasks, its inbox and one line per teammate saying what they did last. The next turn continues the same CLI conversation (`--resume`), so nobody re-reads the repo from scratch.
3. **The protocol.** A CLI cannot call back into crew, so each reply ends with a block crew parses:

   ````text
   ```crew
   task claim 3
   task done 3: added the guard in src/pay.ts and covered it
   task add for codex: cover the 402 path with a test
   task add for agy after #4: document the 402 response once the test is in
   msg agy #3: reuse the guard, do not write a second one
   ask codex: which test covers the 402 path today?
   msg human: should reduced VAT rates be set per product?
   done: took the retry guard, docs still free
   ```
   ````

   Only the last block of a reply counts, so an example earlier in the reply is not applied, and a fenced sample inside a message stays part of it. A member that adds a task and finishes it in the same turn closes it with `task done:` and no id, since peers add tasks at the same moment and a guessed id can be a teammate's. A duplicate or obsolete task comes off the board with `task drop <id>: <why>`, by whoever wrote it, owns it, or anyone when nobody does.

   `ask` is the one call that does not wait a round: crew puts the question to that teammate at once, in its own conversation, and hands the answer back so the asker goes on in the same round. Once per turn, so two members cannot keep asking each other.

4. **The check.** With `"check"` set, crew runs it after a round that closed tasks; a failure puts them back on their closer's list, with the output.

5. **The end.** When the board is empty, the rounds run out or the budget would be crossed, crew writes `report.md`: the board, every message and the `git diff --stat`.

**Three flows.** The flow changes who is woken when, not the protocol:

| Flow | First look | Then |
|---|---|---|
| `peers` | the first member in crew.json splits the goal on the board, then the rest start from it (in plan mode, everyone at once) | whoever has work, mail or something free to claim; the run ends when the board is clear, so a review someone wants is written down as a task (`task add after #3: review ...`) |
| `lead` | the lead alone, who hands the work out | workers are woken by what they were given; each closed task goes back to the lead, who reviews it in the same conversation and hands out fixes; the run ends when the lead adds nothing more |
| `relay` | the first member | each member in turn, reading what the one before handed over; the last one reviews and can give work back; anything left open is then worked as peers |

**A chat is a session.** Every member's CLI conversation is stored with the run. Writing into a finished run (the window, or `crew continue`) wakes it again: in a lead run the lead gets your message, otherwise everyone does, and each CLI resumes the conversation it already had.

**Plan, then work.** A run in `plan` mode is a council: peers propose tasks and argue about them, but nobody claims, closes or edits. Flip it to `work` (the Plan toggle in the window, or `crew mode work`) and the same peers, in the same conversations, start building.

**Worktrees.** With `"worktrees": true` every peer gets its own branch and checkout. `crew land` merges them one by one, and a conflict in one never blocks the others.

**From your own assistant.** `crew mcp` serves the board and mailbox over the [Model Context Protocol](https://modelcontextprotocol.io), so the assistant you already use can read the team and leave a note: `claude mcp add crew -- node /path/to/crew/src/cli.ts mcp`.

## What a run costs

- **Sessions are reused**, so the repo and the rules are read once per member, not once per round.
- **Only what changed is repeated.** Closed tasks fold to the last eight, and the teammates' recap only carries what is new.
- **Every call is priced.** Claude reports its cost and the others report tokens. Both are stored per call and shown in the header, `crew status` and the report.
- **Effort per member.** Cheap seats on `low`, the hard task on `high`, from the crew button or `"effort"` in `crew.json`.
- **A budget stops the run** before a call that would cross it: `limits.maxUsd`, or `--budget <usd>`. It applies to each pass: the start, and each follow-up written into a finished chat. A CLI that reports tokens but no price (Antigravity, for one) is not limited by it.

Tools like [caveman](https://github.com/JuliusBrussee/caveman) shrink what an agent reads inside its own loop. crew's calls get those savings for free when it is installed.

## Configuration

`crew.json` in the project root:

```json
{
  "members": [
    { "name": "claude", "provider": "claude", "role": "implementation", "permission": "full" },
    { "name": "gemini", "provider": "agy", "role": "tests and docs", "effort": "low" },
    { "name": "local", "provider": "ollama", "model": "qwen3:4b", "role": "small refactors" }
  ],
  "flow": "lead",
  "lead": "claude",
  "check": "npm test",
  "limits": { "maxTurns": 4, "timeoutSeconds": 900, "maxUsd": 5 }
}
```

`flow` is `peers` (the default), `lead` or `relay`; `lead` defaults to the first member. `--lead` and `--relay` on `crew up`, and the flow button in the window, override it per run.

`check` is a command crew runs itself after every round in which tasks were closed. Agents with the default permission cannot run commands, so this is how the tests get run: a failure reopens the task for whoever closed it, with the last 40 lines of output (twice at most: a check that never passes leaves the task closed for you to look at), and whoever wrote the task hears the result either way. crew also runs it once before the first round: if it already fails, the first prompt says so, with the output, so the team does not take old failures for its own. `crew init` fills it in when the project makes it plain (`npm test`, `cargo test`, `go test ./...`, `pytest`).

| Provider | CLI | Notes |
|---|---|---|
| `claude` | Claude Code | effort `low` … `max`; sessions resume |
| `agy` | Antigravity | Gemini; `model` from `agy models`; effort `none` … `max`; sessions resume |
| `codex` | Codex CLI | `edits` runs in its `workspace-write` sandbox |
| `openrouter` | Claude Code via OpenRouter | reads `OPENROUTER_API_KEY` from your environment, as [OpenRouter documents](https://openrouter.ai/docs/guides/guides/claude-code-integration) |
| `opencode` | OpenCode | `model` as `provider/model`, so `openrouter/...` works too |
| `hermes` | Hermes Agent | Nous Research |
| `openclaw` | OpenClaw | effort `off` … `high` |
| `gemini` | Gemini CLI | enterprise accounts; everyone else moved to Antigravity |
| `mistral` | Mistral Vibe | sessions resume, effort is its thinking level |
| `qwen` | Qwen Code | sessions resume |
| `kimi` | Kimi Code | |
| `copilot` | GitHub Copilot CLI | effort `low` … `max` |
| `grok` | Grok Build | what Cursor's CLI became |
| `crush` | Crush | effort `low` … `high` |
| `goose` | Goose | |
| `amp` | Amp | approvals follow Amp's own `dangerouslyAllowAll` setting |
| `droid` | Factory Droid | effort `off` … `high`; sessions resume |
| `ollama` | Ollama | local model, no account |
| `custom` | any | `"command": "my-agent --prompt {prompt}"` |

The flags for OpenCode and everything below it come from each CLI's documentation and have not yet run in a real crew. Treat them as a first version, and open an issue when one breaks.

**Your own providers** live in `~/.crew/providers.json` (or *Add your own* in the window) and work in every repository:

```json
{ "providers": [
  { "id": "mine", "label": "My agent", "run": "my-agent --print {prompt}",
    "login": "my-agent login", "status": "my-agent whoami" }
] }
```

`{prompt}` becomes the prompt (without it, the prompt goes on stdin). `status` exits 0 when signed in and prints the account on its first line.

- **`permission`**: `edits` (the default) reads and writes files. `full` may also run commands, so it can run the tests itself.
- **`mcp`** (Claude Code): every call loads your own MCP servers, as every other CLI loads its own setup. `"mcp": false` leaves them out for that member; they were more than half the input of a short call when measured. The window's *Your setup* switch sets both `mcp` and `userSettings`.
- **`userSettings`** (Claude Code): `false` starts that member's calls without your own Claude settings (hooks, permissions, plugins), keeping the project's. Context your hooks add to every session is paid on every call; measured on a trivial call, $0.19 with them and $0.06 without.
- **`env`**: extra environment for one member. Point a CLI at a model on your own machine with `"ANTHROPIC_BASE_URL": "http://127.0.0.1:8080"` (for example [Strata](https://github.com/Niko1221/Strata) or llama.cpp's server) and that seat costs nothing.
- **`maxTurns`** is a safety limit, not a knob: rounds exist to move the board, so a run usually ends long before it.

Use the same provider twice with different roles for two seats on one subscription.

## Safety

- Agents work in your checkout with file-edit permission. Two of them on the same file will fight, which is why they are told to split by file and say when they overlap. Read the diff.
- With `"permission": "full"` an agent can run any command in your shell. Read `.crew/runs/<id>/turns/` afterwards.
- The prompts forbid pushes and history rewrites. That is a request, not a sandbox.
- The local server only answers the window: requests from a browser page or another host are refused.
- `.crew/` holds prompts and replies. It writes its own `.gitignore`, so no `git add -A` (yours or an agent's) commits it.
- A call that runs past `timeoutSeconds` is stopped together with everything it started, so nothing keeps editing into the next round.

## Limits

- Mail is read at the start of a member's next turn, never mid-turn.
- A lead hands work out at the end of its turn and reads the results on its next one. `ask` gets an answer within the round, but only between two calls of the asker, not in the middle of one.
- Rounds are synchronous: a fast peer waits for the slow one.
- With worktrees on, peers do not see each other's edits while they work.
- The budget prices a call with that member's last one, so a call that suddenly costs more can cross it by the difference.
- A task waits for one other task at most.

## Development

```bash
npm test                                         # protocol, store, run loop, auth, MCP, local API, worktrees
cargo test --manifest-path desktop/Cargo.toml    # the chat thread and @mentions
npm run desktop:smoke                            # the window's server starts and answers
```

[`AGENTS.md`](AGENTS.md) routes contributors and agents through the code, and [`map/`](map/) explains each part with links to the lines.

## Credits

Four ideas come from [Orca](https://github.com/stablyai/orca) (MIT): *needs you* for a peer blocked on a human, the diff inside the app, a worktree per worker, and showing each agent what the others are doing. The layout follows [T3 Code](https://github.com/pingdotgg/t3code). Icons are [Lucide](https://lucide.dev) (ISC). No code was copied.

## License

MIT.
