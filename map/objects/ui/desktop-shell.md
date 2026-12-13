---
type: object
cluster: ui
universe: live
status: verified (2026-12-13, uncommitted)
entity: desktop/src/main.rs
---

# Desktop shell

A native GPUI window that shows the same local app: it spawns `crew ui --no-open --port 0 --json` as a child, reads the JSON line with the URL and renders the board itself in Rust. No webview, no HTML, no browser engine — the window is GPU-drawn by [GPUI](https://github.com/zed-industries/zed) (`gpui` 0.3 + `gpui_platform` from crates.io), with a per-platform backend: Metal on macOS, Vulkan over Wayland/X11 on Linux. The server is a child of the window, so closing the window kills the server.

## Why this shape

"A desktop window, not a browser tab" (v0.5.0) without shipping a browser: the Electron shell bundled Chromium (~200 MB of RAM for a view that is a list of cards); GPUI draws the same information in one native process. The shell stays glue — every byte of app logic still lives in the Node CLI, and the browser and the desktop window run identical servers.

## Shape

- Resolves the repo from the first non-flag argv, defaulting to cwd — `desktop/src/main.rs:1486`.
- Spawns the CLI at `../src/cli.ts` relative to the crate, resolved at compile time — `cli_path`, `desktop/src/main.rs:333`; the child command line is `ui --no-open --port 0 --json` — `desktop/src/main.rs:341`.
- Reads the child's stdout until the JSON line with the port arrives, then keeps draining the pipe in a thread so the server never blocks — `spawn_server`, `desktop/src/main.rs:338`.
- Talks to the server with a hand-rolled localhost HTTP client (no request library), including chunked-transfer decoding because Node sends `Transfer-Encoding: chunked` — `http`, `desktop/src/main.rs:286`, `dechunk`, `desktop/src/main.rs:262`.
- A poller task fetches `/api/state` about once a second on a background thread and updates the window entity; `POST /api/runs` and `POST /api/say` go back over the same client — `poll_loop`, `desktop/src/main.rs:1573`.
- The server is spawned as its own process-group leader (`process_group(0)`, `desktop/src/main.rs:373`); window close signals the whole group so the node server, the agent CLIs mid-round and their own children all die with the window — SIGTERM, then SIGKILL after two seconds — `impl Drop for Server`, `desktop/src/main.rs:328`.
- `--smoke` flag: spawn the server, verify one `/api/state` round-trip, print `SMOKE_OK`/`SMOKE_FAIL` and exit without opening a window — `desktop/src/main.rs:1484`.
- Started via `crew desktop <folder>`, which looks for `desktop/target/release/crew-desktop` (falling back to the debug build) — `src/cli.ts:196`. Built with `cargo build --release --manifest-path desktop/Cargo.toml`; the Rust toolchain is pinned in `desktop/rust-toolchain.toml` (GPUI needs 1.100).

Citations: `desktop/src/main.rs:341`, `desktop/src/main.rs:338`, `desktop/src/main.rs:1484`

## Connected to

- **owns:** the window, the poller task and the server child process.
- **owned-by:** `crew desktop` (the CLI spawns the shell).
- **joins:** the [ui-server](ui-server.md) it wraps.
- **looks-like-but-is-not:** not a second app and not a provider: it renders exactly what the browser would, from the same `/api/state`.

## If you change this

- **Hits:** the `--json` contract (both sides must change together: `desktop/src/main.rs:341` and `startUi` in `src/server.ts:212`), `crew desktop` in `src/cli.ts`, the `desktop` and `desktop:smoke` npm scripts, `desktop/rust-toolchain.toml`.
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
