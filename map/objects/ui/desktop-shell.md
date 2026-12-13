---
type: object
cluster: ui
universe: live
status: verified (2026-12-13, uncommitted)
entity: desktop/src/main.rs
---

# Desktop shell

The app: a native GPUI window with one group chat per run. It spawns `crew serve --port 0` as a child, reads the JSON line with the URL and renders everything itself in Rust. No webview, no HTML, no browser engine — the window is GPU-drawn by [GPUI](https://github.com/zed-industries/zed) (`gpui` 0.3 + `gpui_platform` from crates.io), with a per-platform backend: Metal on macOS, Vulkan over Wayland/X11 on Linux. The server is a child of the window, so closing the window kills the server.

## Why this shape

"A desktop window, not a browser tab" (v0.5.0) without shipping a browser: the Electron shell bundled Chromium (~200 MB of RAM for a view that is a list of cards); GPUI draws the same information in one native process. The shell stays glue — every byte of app logic still lives in the Node CLI. The browser page was dropped on 2026-12-13: the window is the only app.

## Shape

- The chat: messages and turns merged by time (`chat_entries`, `desktop/src/main.rs:1853`), each peer under its own name and provider icon, your goal and messages as bubbles, a message to everyone shown once (`timeline`, `desktop/src/main.rs:1244`).
- The composer starts a run when nobody is working and talks to the crew while they are: plain text to everyone (`to: "all"`), `@name …` to one (`send`, `desktop/src/main.rs:543`; `split_mention`, `desktop/src/main.rs:2006`).
- macOS: the window is created hidden and shown without AppKit's open animation, which stalls half-way when the app opens in the background (`show_without_animation`, `desktop/src/main.rs:2179`).
- Resolves the repo from the first non-flag argv (or `CREW_REPO`), defaulting to cwd — `desktop/src/main.rs:2070`.
- Spawns the CLI at `../src/cli.ts` relative to the crate, resolved at compile time — `cli_path`, `desktop/src/main.rs:403`; the child command line is `serve --port 0` — `desktop/src/main.rs:423`.
- Reads the child's stdout until the JSON line with the port arrives, then keeps draining the pipe in a thread so the server never blocks — `spawn_server`, `desktop/src/main.rs:408`.
- Talks to the server with a hand-rolled localhost HTTP client (no request library), including chunked-transfer decoding because Node sends `Transfer-Encoding: chunked` — `http`, `desktop/src/main.rs:330`, `dechunk`, `desktop/src/main.rs:306`.
- A poller task fetches `/api/state` about once a second on a background thread and updates the window entity; `POST /api/runs` and `POST /api/say` go back over the same client — `poll_loop`, `desktop/src/main.rs:2206`.
- The server is spawned as its own process-group leader (`process_group(0)`, `desktop/src/main.rs:415`); window close signals the whole group so the node server, the agent CLIs mid-round and their own children all die with the window — SIGTERM, then SIGKILL after two seconds — `impl Drop for Server`, `desktop/src/main.rs:370`.
- `--smoke` flag: spawn the server, verify one `/api/state` round-trip, print `SMOKE_OK`/`SMOKE_FAIL` and exit without opening a window — `desktop/src/main.rs:2070`.
- Started via `crew ui <folder>` (or `crew desktop`), which looks for `desktop/target/release/crew-desktop` (falling back to the debug build) — `cmdDesktop`, `src/cli.ts:267`. Built with `cargo build --release --manifest-path desktop/Cargo.toml`; the Rust toolchain is pinned in `desktop/rust-toolchain.toml` (GPUI needs 1.100).

Citations: `desktop/src/main.rs:423`, `desktop/src/main.rs:1853`, `desktop/src/main.rs:2179`

## Connected to

- **owns:** the window, the poller task and the server child process.
- **owned-by:** `crew ui` / `crew desktop` (the CLI spawns the shell).
- **joins:** the [ui-server](ui-server.md) it wraps.
- **looks-like-but-is-not:** not a provider: it renders `/api/state` and posts back to the same server.

## If you change this

- **Hits:** the JSON-line contract (both sides change together: `desktop/src/main.rs:423` and `startUi` in `src/server.ts:428`), `crew ui`/`crew serve` in `src/cli.ts`, the `desktop` and `desktop:smoke` npm scripts, `desktop/rust-toolchain.toml`.
- **Does not hit:** the round loop, the protocol, the db.

## Surfaces

| Surface | Role |
|---|---|
| person | opens/reads the window |
| `crew desktop` | spawns it |
| `npm run desktop` | build + open |
| `npm run desktop:smoke` | headless check of the whole shell + server round-trip |

## See

- Source: `desktop/src/main.rs`, `desktop/Cargo.toml`, `desktop/rust-toolchain.toml`
