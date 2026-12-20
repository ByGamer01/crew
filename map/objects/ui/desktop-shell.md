---
type: object
cluster: ui
universe: live
status: stale (marked 2026-12-18 on vibe/crew-stop-run: stop support changed this subject; the launch, Node and text-input bullets were refreshed 2026-12-20 on claude/distracted-cannon-3a76ec; the other citations still need a pass)
entity: desktop/src/app.rs
---

# Desktop shell

The app: a native GPUI window with one group chat per run. It spawns `crew serve --port 0` as a child, reads the JSON line with the URL and renders everything itself in Rust. No webview, no HTML, no browser engine — the window is GPU-drawn by [GPUI](https://github.com/zed-industries/zed) (`gpui` 0.3 + `gpui_platform` from crates.io), with a per-platform backend: Metal on macOS, Vulkan over Wayland/X11 on Linux. The server is a child of the window, so closing the window kills the server.

## Why this shape

"A desktop window, not a browser tab" (v0.5.0) without shipping a browser: the Electron shell bundled Chromium (~200 MB of RAM for a view that is a list of cards); GPUI draws the same information in one native process. The shell stays glue — every byte of app logic still lives in the Node CLI. The browser page was dropped on 2026-12-13: the window is the only app.

## Shape

One crate, one file per job:

| File | Job |
|---|---|
| `main.rs` | argv, `--smoke`, the window, the poller |
| `server.rs` | the `crew serve` child and the localhost HTTP client |
| `state.rs` | `/api/state` and `/api/providers` parsed into plain structs |
| `app.rs` | the view: sidebar, header, composer with the crew picker, side panel, settings |
| `chat.rs` | the thread: messages and turns merged in order, peer work folded, `@mentions` |
| `panel.rs` | the board and the diff |
| `theme.rs` | palette, Lucide icons (`desktop/icons`, compiled in), avatars, caret |

- The chat: messages and turns merged by time (`chat_entries`, `desktop/src/chat.rs:167`), each peer under its own name and provider icon, a message to everyone shown once (`timeline`, `desktop/src/chat.rs:17`). What the peers did and told each other folds into one "worked · N steps" row per stretch, unfolded on click; questions for you and failures stay in view (`fold_work`, `desktop/src/chat.rs:116`).
- The composer starts a run in a new chat and writes into the chat on screen otherwise: plain text to everyone (`to: "all"`), `@name …` to one; a finished chat is taken up again (`send`, `desktop/src/app.rs:167`; `shown_run`, `desktop/src/app.rs:146`).
- The flow button picks *Peers*, *Lead: <member>* or *Relay* for the next run (`flow_button`, `desktop/src/app.rs:632`; `flow_menu`, `desktop/src/app.rs:661`); the header shows a run's flow.
- The crew picker sends `members` and `effort` with `POST /api/runs`: who joins, and how hard each one thinks (`crew_picker`, `desktop/src/app.rs:759`; `picked`, `desktop/src/app.rs:160`).
- Providers (the gear) lists `/api/providers`, installed first, each under its logo (Lobe Icons, MIT, in `desktop/icons/logos/` — `provider_mark`, `desktop/src/theme.rs:124`), and drives `/api/install`, `/api/login`, `/api/login/input` and `/api/logout`; a sign-in that needs a terminal opens one, the others show their output, open the link and take the code (`settings`, `desktop/src/app.rs:1036`; `provider_row`, `desktop/src/app.rs:1098`; `login_card`, `desktop/src/app.rs:1279`). *Add your own* posts a provider to `/api/providers` (`add_provider_form`, `desktop/src/app.rs:1172`).
- The crew picker also lists installed CLIs that have no seat yet; a click posts `/api/members` (`desktop/src/app.rs:859`), and a server refusal shows in the banner (`refusal`, `desktop/src/app.rs:1482`). The folder under the composer opens another folder in a window of its own, the shield switches the picked members between edits only and full access (`POST /api/permission`), *Your setup* / *Clean setup* loads their own CLI setup or not (`POST /api/personal`), and a click outside closes any open menu (`context_row`, `desktop/src/app.rs:935`).
- macOS: the window is created hidden, loses AppKit's open animation and comes forward after its first frame, or after 300 ms, asking for focus as it shows, so Stage Manager centres it instead of leaving it in its side strip (`show_without_animation`, `desktop/src/main.rs:133`).
- Takes the repo from the first non-flag argv, `CREW_REPO`, the folder used last time (`last_folder`, `desktop/src/main.rs:27`) or, on macOS, the system folder picker (`ask_folder`, `desktop/src/main.rs:40`), so a Dock launch never runs agents in `/` or `$HOME`; with none (or the picker cancelled) it exits (`desktop/src/main.rs:71`). Errors without a terminal show in a dialog (`alert`, `desktop/src/main.rs:53`).
- Spawns the CLI from `CREW_CLI`, else the app's own `Contents/Resources/src/cli.ts`, else `../src/cli.ts` of the crate that compiled it — `cli_path`, `desktop/src/server.rs:86`; the child command line is `serve --port 0` — `desktop/src/server.rs:164`.
- Finds a Node 24+ on the login shell's PATH plus the usual install dirs, since a Dock launch gets launchd's bare PATH, and passes that PATH to the server and so to the agents — `full_path`, `desktop/src/server.rs:101`; `find_node`, `desktop/src/server.rs:126`.
- Text fields (composer, search, login code) take their characters from the OS text input (`EntityInputHandler`, `desktop/src/app.rs:1466`, registered per field by `text_input`, `desktop/src/app.rs:1417`); their key handler keeps enter, escape, backspace and paste (`edit`, `desktop/src/app.rs:270`).
- Reads the child's stdout until the JSON line with the port arrives, then keeps draining the pipe in a thread so the server never blocks — `spawn_server`, `desktop/src/server.rs:147`.
- Talks to the server with a hand-rolled localhost HTTP client (the server always sends `Content-Length`) — `http`, `desktop/src/server.rs:11`.
- A poller fetches `/api/state` about once a second, or right after a POST, and holds the view weakly so closing the window ends it — `poll_loop`, `desktop/src/main.rs:162`.
- The server is its own process-group leader (`process_group(0)`, `desktop/src/server.rs:155`); dropping it signals the whole group, SIGTERM then SIGKILL, so the agents die with the window — `impl Drop for Server`, `desktop/src/server.rs:46`. The server also exits when its stdin pipe closes, which covers a killed window.
- `--smoke`: spawn the server, check one `/api/state` round-trip, print `SMOKE_OK`/`SMOKE_FAIL`, exit without a window — `desktop/src/main.rs:22`.
- Started via `crew ui <folder>` (or `crew desktop`), which looks for `desktop/target/release/crew-desktop`, then the debug build — `cmdDesktop`, `src/cli.ts:376`.

Citations: `desktop/src/server.rs:100`, `desktop/src/chat.rs:167`, `desktop/src/main.rs:133`

## Connected to

- **owns:** the window, the poller task and the server child process.
- **owned-by:** `crew ui` / `crew desktop` (the CLI spawns the shell).
- **joins:** the [ui-server](ui-server.md) it wraps.
- **looks-like-but-is-not:** not a provider: it renders `/api/state` and posts back to the same server.

## If you change this

- **Hits:** the JSON-line contract (both sides change together: `desktop/src/server.rs:100` and `startUi` in `src/server.ts:545`), the payload fields `state.rs` reads, `crew ui`/`crew serve` in `src/cli.ts`, the `desktop` and `desktop:smoke` npm scripts, `desktop/rust-toolchain.toml`.
- **Does not hit:** the round loop, the protocol, the db.

## Surfaces

| Surface | Role |
|---|---|
| person | opens/reads the window |
| `crew desktop` | spawns it |
| `npm run desktop` | build + open |
| `npm run desktop:smoke` | headless check of the whole shell + server round-trip |

## See

- Source: `desktop/src/`, `desktop/icons/`, `desktop/Cargo.toml`, `desktop/rust-toolchain.toml`
