# crew

**Your coding agents in one group chat: as peers, under a lead, or as a relay.**

crew puts the agent CLIs you already use (Claude Code, Antigravity, Codex, OpenCode, Copilot, Qwen, Mistral Vibe, Ollama and more) in one chat on one repository. You write the goal; they split the work on a shared board, message each other, and ask you when only you can decide.

crew never calls a model API. It runs the CLIs on your machine, signed in as you, so it spends your own subscriptions.

> **Public beta.** crew is free and open source (MIT). Expect rough edges, and please open an issue when you hit one.

[![Watch the 45-second demo: claude and vibe split a goal on a shared board, crew runs the tests, and every change lands in one diff](docs/crew-demo.png)](docs/crew-demo.mp4)

*The 45-second demo, sound on.*

![A finished run: claude fixes the bug, hands vibe the test and the README, crew runs the check, claude reviews](docs/chat.png)

![A new chat: pick which AIs work on it and how hard each one thinks](docs/new-chat.png)

![The crew at work: three tasks done, claude reviewing the last one](docs/working.png)

## Install

You need **Node 24+** (built-in SQLite and TypeScript, so no `npm install`) and **Rust** for the desktop window.

```bash
git clone https://github.com/ByGamer01/crew
cd crew
npm link                                                  # puts `crew` on your PATH
cargo build --release --manifest-path desktop/Cargo.toml  # the window
```

- **macOS:** Xcode with the Metal toolchain (`xcodebuild -downloadComponent MetalToolchain`). Optional: `npm run desktop:bundle` builds your own `desktop/app/Crew.app` (the native window plus its TypeScript CLI) to keep in Applications or the Dock. There is no prebuilt download: you build it from source, so macOS opens it without a warning. The app needs Node 24+ at runtime.
- **Windows:** MSVC build tools.
- **Linux:** the X11/Wayland dev packages listed in [`.github/workflows/desktop.yml`](.github/workflows/desktop.yml), then `scripts/install-linux-desktop.sh`.

## Use

```bash
cd your-project
crew doctor    # which agent CLIs are installed, and who they are signed in as
crew init      # writes crew.json from what it found
crew ui        # opens the window on this folder
```

Or from the terminal:

```bash
crew up "Make the tests pass and document divide()"
crew up "Add rate limiting" --lead claude           # claude hands out the work and reviews it
crew up "Ship the export" --relay claude,agy,codex  # each one hands over to the next
crew continue "Also log every retry"                # same run, same board, same agent sessions
crew up "..." --dry-run                             # write the prompts to .crew/prompts.md, call nothing
```

`node src/cli.ts --help` lists every command. A minimal `crew.json`:

```json
{
  "members": [
    { "name": "claude", "provider": "claude", "role": "lead and review" },
    { "name": "agy", "provider": "agy", "role": "implementation" }
  ],
  "flow": "lead",
  "check": "npm test",
  "limits": { "maxTurns": 4, "maxUsd": 5 }
}
```

See [`crew.example.json`](crew.example.json) for more options.

## Test

```bash
npm test                                         # protocol, store, run loop, auth, MCP, local API, worktrees
cargo test --manifest-path desktop/Cargo.toml    # the chat thread and @mentions
npm run desktop:smoke                            # the window's server starts and answers
```

## How it works

1. **First look.** Each member reads the repo and writes tasks on the board: work it takes, work it leaves for anyone, or work it hands to a teammate.
2. **Rounds.** Every member with work or mail gets one turn, in parallel. A turn is one CLI call. Its prompt carries the goal, the board, its own tasks, its inbox and one line per teammate on what they did last.
3. **Protocol.** A CLI cannot call back into crew, so each reply ends with a ```` ```crew ```` block (`task claim 3`, `task done 3: ...`, `msg agy: ...`, `ask codex: ...`) that crew parses.
4. **Check.** With `check` set, crew runs it after each round that closed tasks. A failure reopens the task for whoever closed it, with the output attached.
5. **Someone runs out.** When a member's calls fail two rounds in a row (its plan hit its limit, its sign-in expired), its open tasks go back on the board for the others and you are told why. `crew continue` calls it again.
6. **End.** When the board is clear, the rounds run out or the budget would be crossed, crew writes `report.md`.

Flows change who is woken when: **peers** (everyone claims work), **lead** (one member hands out work and reviews it), **relay** (each member in turn).

### Tokens, quotas and context

Each member is a **separate process with its own session**, as if each ran in its own terminal:

- **Quotas are separate.** Each provider bills only what its own CLI sends. Antigravity's tokens never count against your Claude quota.
- **Contexts are separate.** One agent's conversation never enters another's, so Claude compacts only on its own history.
- **The only thing shared is the board.** Each prompt includes the board, the member's inbox and a one-line recap per teammate. If a teammate writes long messages, that text is paid for by every reader. Closed tasks fold to the last eight to keep this small.
- **Files are files.** If one agent writes a lot of code and another reads it, the reader pays for reading it, as with any file.
- **Sessions are resumed**, so the repo is read once per member, not once per round. `crew continue` keeps growing the same sessions; a new chat starts every agent with a clean context.

## Architecture

```
 desktop/ (Rust + GPUI window)          crew CLI (src/cli.ts)
            │  HTTP on 127.0.0.1               │
            └──────────► src/server.ts ◄───────┘
                              │
                         src/run.ts  ── round loop
                    ┌─────────┼──────────┐
              src/prompt.ts   │    src/protocol.ts
              (what each      │    (parses ```crew blocks)
               agent sees)    │
                       src/invoke.ts ── spawns one CLI call per turn
                              │
           claude · agy · codex · ollama · custom … (src/providers.ts)

 State: .crew/crew.db (SQLite, src/db.ts): runs, members + session ids, tasks, messages, turns, usage
```

- **No model API, no credentials.** crew drives installed CLIs; each keeps its own login.
- **One store.** The window and the CLI share `.crew/crew.db`, so a run started in one shows up live in the other.
- **Local only.** The server listens on `127.0.0.1` and refuses requests from browsers or other hosts.
- **Optional worktrees.** With `"worktrees": true` every member gets its own branch; `crew land` merges them.
- **MCP.** `crew mcp` serves the board and mailbox to any MCP client.

[`AGENTS.md`](AGENTS.md) and [`map/`](map/) explain each module with links to the code.

## Safety

Agents work in your checkout. With `"permission": "full"` they can run any shell command. The prompts forbid pushes and history rewrites, but that is a request, not a sandbox. Read the diff.

In **Plan** mode (the *Plan* button, or `crew up "..." --mode plan`) the crew proposes and argues, and crew starts each CLI read-only, whatever its permission: Claude Code, Antigravity, Codex, Gemini, Qwen, Copilot, Vibe, Droid, and Grok on macOS and Linux (Ollama only ever writes text). What your own CLI settings always allow, such as a command or an MCP server you trust, may still run and write files, and Gemini ignores crew's lock on a machine whose administrator sets its policies. OpenCode can still write through its shell, and Hermes, OpenClaw, Kimi, Crush, Goose, Amp and custom commands have no read-only mode crew can rely on: for them it stays a request, and crew says so in the chat. A switch counts from each member's next call: one already running keeps the permission it started with, and in Work everyone gets their own back.

## License

MIT. Ideas from [Orca](https://github.com/stablyai/orca); layout follows [T3 Code](https://github.com/pingdotgg/t3code); icons from [Lucide](https://lucide.dev).
