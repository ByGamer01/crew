# Changelog

What changed in crew, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

### Added
- Mistral Vibe as a provider (`mistral`): headless, resumable, with its thinking levels as effort; Settings shows it signed in once Vibe saved a sign-in or `MISTRAL_API_KEY` is set.
- A *Your setup* / *Clean setup* switch under the composer: loads the picked members' own CLI setup or leaves it out (`POST /api/personal`).
- In a chat, the crew picker links to *Providers and sign-in…*.
- `promo/`: a Remotion project for the launch video (`npm run render`).
- Stop an active run: `POST /api/stop` (202 when a run is going, 409 when not) kills the calls in flight with their process trees, starts no new round, call or check, and ends the run `stopped` instead of failed; the composer has a stop button and Ctrl-C does the same in `crew up` / `crew continue`.
- When a member's calls fail two rounds in a row (its plan ran out, its sign-in expired), its open tasks go back on the board, as does what you write to it alone: the lead hands them out again, or its peers take them. The chat and the report say why, and crew does not call it again until you continue the run. If nobody's calls get through, nothing moves.
- `task claim <id> for <member>` hands a task nobody owns to a teammate. It keeps its number, so what waits for it still waits; it is how a lead hands out unclaimed work.

### Changed
- Plan mode is a lock and no longer a request: while the crew plans, each CLI that can be started read-only is, even for a member with *Full access*; what your own CLI settings always allow may still run. A switch counts from each member's next call, in the same session, and in Work everyone gets their own permission back. The chat says which members crew cannot lock (OpenCode, Hermes, OpenClaw, Kimi, Crush, Goose, Amp and custom commands).
- No prebuilt DMG: you install crew from the terminal and build the desktop app yourself (`npm run desktop:bundle` on macOS); `scripts/package-macos.sh` is gone.
- The macOS bundle includes the TypeScript CLI and package metadata instead of reading `src/cli.ts` from the checkout that compiled it.
- Every CLI loads your own setup by default; Claude Code now keeps your MCP servers too (`"mcp": false` leaves them out).
- With no agent in the crew yet, the crew button reads *Add your first agent* and the composer says to pick one with +.
- An unfolded "worked" stretch is one card with a row per step, read as thoughts rather than messages.
- Provider logos stand on their own, without a tile.

### Fixed
- Crew.app opens from Finder or the Dock: it reopens the last folder or asks for one, finds Node 24+ through your login shell's PATH (Homebrew, nvm, Volta) and hands that PATH to the agents, and says what is missing in a dialog. Before, it quit at once without a terminal.
- The bundle is signed after every file is inside, so macOS no longer reports "code has no resources".
- The composer, search and login-code fields take text from the OS text input, so dictation, the emoji picker, input methods and synthetic input type what they should instead of the base key.
- Window-creation failures are reported and exit nonzero instead of leaving the server running without a window.
- What each agent answers shows in the chat as its message, in earlier chats too; before, only its one-line summary did, folded in the steps.
- A failed call shows what the CLI answered ("You've hit your limit") instead of only `exited with code 1`.
- Empty text fields put the caret before their hint, lined up with the text, so the hint reads as a placeholder.
- The breadcrumb above the chat leads back to it, from settings too.

## 2026-12-16 — #20

### Added
- The folder under the composer opens another folder in a window of its own.
- The shield switches the picked members between *Edits only* and *Full access* (`POST /api/permission`).
- Effort is a dropdown with every level.

### Changed
- Plan/Work shows the mode the next run starts in.
- No cost in the window: most seats run on a subscription.

### Fixed
- A message that asks for no work ("hola") is answered once instead of becoming a task the crew works on for rounds.
- A broken `crew.json` says why it cannot be read, on one line, and adding a provider then says so too; crew never rewrites it.
- Settings scrolls, and the gear and *Back to chat* leave it.
- One menu at a time, and a click outside closes it.
- A refused click shows the server's reason instead of doing nothing.

## 2026-12-15 — #19

### Fixed
- Peers learn that a run ends with the board, so a review is written down as a task.
- Round-0 mail and tasks reach everyone; the check report is one line per note, and a final failure shows its output once.

## 2026-12-14 — #18

### Added
- The native desktop window as the app, per-chat task numbers and smarter orchestration.

## 2026-12-13 — #1 to #17

### Added
- A native GPUI window on macOS, Windows and Linux, built and packaged by CI, with one group chat for the crew (the web app is gone).
- Sign-in for each provider from the window; a free seat; the team over MCP (`crew mcp`).
- Plan and work modes, switchable mid-run; effort per member; a board that folds.
- Worktrees per peer and a recap of what everyone did.
- Peers can ask you a question.
- The codebase map in `map/`.

### Fixed
- The next call is priced before it starts, so a budget is not overshot.

## 0.8.0 — 2026-12-13
- Each peer's conversation is resumed; every call is priced and a run can be capped.

## 0.7.0 — 2026-12-13
- Worktrees per peer, and everyone sees what the others did.

## 0.6.0 — 2026-12-13
- Peers can ask you, and answer you.

## 0.5.0 — 2026-12-13
- A desktop window, not a browser tab.

## 0.4.0 — 2026-12-13
- The app.

## 0.3.0 — 2026-12-13
- Renamed to crew.

## 0.2.0 — 2026-12-13
- Peers instead of a leader.

## 0.1.0 — 2026-12-13
- First release, as buzon: a team of local agent CLIs with a mailbox.
