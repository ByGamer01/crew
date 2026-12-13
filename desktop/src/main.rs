// Native desktop window for `crew ui`: spawns the Node server as a child
// process (same `--json` contract the Electron shell used) and renders the
// board, mailbox, report, changes and composer natively with GPUI.
// No webview, no HTML, no browser engine: one process, one GPU-drawn window.

use gpui::prelude::*;
use gpui::{
    rgb, Animation, AnimationExt, App, AppContext, AsyncApp, Bounds, ClickEvent, Context, Entity,
    FocusHandle, KeyDownEvent, Render, SharedString, TitlebarOptions, Window, WindowBounds,
    WindowOptions, div, ease_in_out, px, size,
};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

/// Fast-out easing for entrances: quick, then settles.
fn ease_out(delta: f32) -> f32 {
    1. - (1. - delta).powi(5)
}

/// Room the macOS traffic lights take when the app draws its own title bar.
#[cfg(target_os = "macos")]
const TITLE_INSET: f32 = 76.;
#[cfg(not(target_os = "macos"))]
const TITLE_INSET: f32 = 12.;

// ── palette (borrowed from T3 Code's dark theme) ───────────────────────────
const fn rgba(hex: u32, a: f32) -> gpui::Rgba {
    let mut color = hex_rgb(hex);
    color.a = a;
    color
}

const fn hex_rgb(hex: u32) -> gpui::Rgba {
    let bytes = hex.to_be_bytes();
    gpui::Rgba {
        r: bytes[1] as f32 / 255.0,
        g: bytes[2] as f32 / 255.0,
        b: bytes[3] as f32 / 255.0,
        a: 1.0,
    }
}

// T3 Code's dark theme, taken from its own tokens (apps/web/src/index.css):
// a true black canvas, surfaces one step above it, hairline white borders and
// one blue accent read from oklch(0.571 0.21 264).
const CANVAS: gpui::Rgba = hex_rgb(0x000000);
const SURFACE: gpui::Rgba = hex_rgb(0x0a0a0a);
const RAISED: gpui::Rgba = hex_rgb(0x121316);
const SIDEBAR_BG: gpui::Rgba = hex_rgb(0x0b0b0b);
const SELECTED: gpui::Rgba = hex_rgb(0x1c1d20);
const BORDER: gpui::Rgba = rgba(0xffffff, 0.08);
const BORDER2: gpui::Rgba = rgba(0xffffff, 0.14);
const TEXT: gpui::Rgba = hex_rgb(0xf5f5f5);
const MUTED: gpui::Rgba = hex_rgb(0xa1a1a1);
const ACCENT_SOFT: gpui::Rgba = hex_rgb(0x7b93ff);
const ERROR: gpui::Rgba = hex_rgb(0xf87171);
const WARNING: gpui::Rgba = hex_rgb(0xfbbf24);
const GOOD: gpui::Rgba = hex_rgb(0x34d399);
const WHITE: gpui::Rgba = hex_rgb(0xffffff);
const CLEAR: gpui::Rgba = gpui::Rgba { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };

fn member_color(name: &str) -> gpui::Rgba {
    let mut h: u32 = 0;
    for c in name.chars() {
        h = h.wrapping_mul(31).wrapping_add(c as u32);
    }
    let sector = (h % 360) as f32 / 60.0;
    let f = sector - sector.floor();
    let q = 1.0 - f;
    let (r, g, b) = match sector as u32 {
        0 => (1.0, f, 0.0),
        1 => (q, 1.0, 0.0),
        2 => (0.0, 1.0, f),
        3 => (0.0, q, 1.0),
        4 => (f, 0.0, 1.0),
        _ => (1.0, 0.0, q),
    };
    rgb(
        (((r * 160.0 + 40.0) as u32) << 16)
            | (((g * 130.0 + 55.0) as u32) << 8)
            | (b * 130.0 + 55.0) as u32,
    )
}

// ── state model (mirrors /api/state) ───────────────────────────────────────

#[derive(Clone, Default)]
struct MemberCfg {
    name: String,
    provider: String,
}

#[derive(Clone, Default)]
struct RunBrief {
    id: String,
    goal: String,
    status: String,
    started_at: String,
}

#[derive(Clone, Default)]
struct Task {
    id: i64,
    title: String,
    result: Option<String>,
    assignee: Option<String>,
    status: String,
}

#[derive(Clone, Default)]
struct Message {
    from: String,
    to: String,
    task_id: Option<i64>,
    body: String,
    /// Full ISO timestamp: the chat interleaves messages and turns by it.
    at: String,
}

/// One member's call in one round, with what it said it did.
#[derive(Clone, Default)]
struct Turn {
    member: String,
    n: i64,
    summary: Option<String>,
    error: Option<String>,
    at: String,
}

/// What the run cost so far; `cost_usd` is null when no call was priced.
#[derive(Clone, Default)]
struct Spend {
    calls: i64,
    cost_usd: Option<f64>,
}

/// A peer's private branch for the run (the `worktrees` table).
#[derive(Clone, Default)]
struct Worktree {
    member: String,
    branch: String,
}

#[derive(Clone, Default)]
struct Diff {
    stat: String,
    untracked: String,
    patch: String,
    truncated: bool,
}

#[derive(Clone, Default)]
struct RunDetail {
    id: String,
    goal: String,
    status: String,
    mode: String,
    ended_at: String,
    members: Vec<String>,
    tasks: Vec<Task>,
    messages: Vec<Message>,
    turns: Vec<Turn>,
    spend: Spend,
    worktrees: Vec<Worktree>,
}

#[derive(Clone, Default)]
struct State {
    repo: String,
    hint: Option<String>,
    members_cfg: Vec<MemberCfg>,
    runs: Vec<RunBrief>,
    active: bool,
    run: Option<RunDetail>,
    report: String,
    diff: Option<Diff>,
    offline: bool,
}

fn field<'a>(v: &'a Value, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    v.get(k).unwrap_or(&NULL)
}
fn text(v: &Value, k: &str) -> String {
    field(v, k).as_str().unwrap_or("").to_string()
}
fn opt_text(v: &Value, k: &str) -> Option<String> {
    match field(v, k) {
        Value::Null => None,
        other => other.as_str().map(|s| s.to_string()),
    }
}
fn integer(v: &Value, k: &str) -> i64 {
    field(v, k).as_i64().unwrap_or(0)
}
fn array<'a>(v: &'a Value, k: &str) -> Vec<&'a Value> {
    field(v, k)
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default()
}

fn parse_state(v: &Value) -> State {
    let mut st = State {
        repo: text(v, "repo"),
        hint: opt_text(v, "hint"),
        offline: false,
        ..State::default()
    };
    st.members_cfg = array(field(v, "config"), "members")
        .iter()
        .map(|m| MemberCfg {
            name: text(m, "name"),
            provider: text(m, "provider"),
        })
        .collect();
    st.runs = array(v, "runs")
        .iter()
        .map(|r| RunBrief {
            id: text(r, "id"),
            goal: text(r, "goal"),
            status: text(r, "status"),
            started_at: text(r, "started_at"),
        })
        .collect();
    st.active = matches!(field(v, "active"), Value::Object(_));
    if let Some(run) = field(v, "run").as_object() {
        let run = Value::Object(run.clone());
        let mut rd = RunDetail {
            id: text(&run, "id"),
            goal: text(&run, "goal"),
            status: text(&run, "status"),
            mode: text(&run, "mode"),
            ended_at: text(&run, "ended_at"),
            ..RunDetail::default()
        };
        rd.members = array(&run, "members")
            .iter()
            .map(|m| text(m, "name"))
            .collect();
        rd.tasks = array(&run, "tasks")
            .iter()
            .map(|t| Task {
                id: integer(t, "id"),
                title: text(t, "title"),
                result: opt_text(t, "result"),
                assignee: opt_text(t, "assignee"),
                status: text(t, "status"),
            })
            .collect();
        rd.messages = array(&run, "messages")
            .iter()
            .map(|m| Message {
                from: text(m, "from_name"),
                to: text(m, "to_name"),
                task_id: field(m, "task_id").as_i64(),
                body: text(m, "body"),
                at: text(m, "created_at"),
            })
            .collect();
        rd.turns = array(&run, "turns")
            .iter()
            .map(|t| Turn {
                member: text(t, "member"),
                n: integer(t, "n"),
                summary: opt_text(t, "summary").filter(|s| !s.trim().is_empty()),
                error: opt_text(t, "error").filter(|s| !s.trim().is_empty()),
                at: text(t, "ended_at"),
            })
            .collect();
        rd.spend = Spend {
            calls: integer(field(&run, "spend"), "calls"),
            cost_usd: field(field(&run, "spend"), "costUsd").as_f64(),
        };
        rd.worktrees = array(&run, "worktrees")
            .iter()
            .map(|w| Worktree {
                member: text(w, "member"),
                branch: text(w, "branch"),
            })
            .collect();
        st.run = Some(rd);
    }
    st.report = text(v, "report");
    if field(v, "diff").is_object() {
        let d = field(v, "diff");
        st.diff = Some(Diff {
            stat: text(d, "stat"),
            untracked: text(d, "untracked"),
            patch: text(d, "patch"),
            truncated: field(d, "truncated").as_bool().unwrap_or(false),
        });
    }
    st
}

// ── tiny localhost HTTP client (no dependencies) ──────────────────────────

/// Decode a chunked transfer-coding body (what Node's http server sends).
fn dechunk(mut rest: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(line_end) = rest.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size = usize::from_str_radix(String::from_utf8_lossy(&rest[..line_end]).trim(), 16)
            .unwrap_or(0);
        if size == 0 {
            break;
        }
        let start = line_end + 2;
        let end = (start + size).min(rest.len());
        out.extend_from_slice(&rest[start..end]);
        rest = &rest[end..];
        if rest.len() >= 2 && &rest[..2] == b"\r\n" {
            rest = &rest[2..];
        } else {
            break;
        }
    }
    out
}

fn http(port: u16, method: &str, path: &str, body: Option<&str>) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(6)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(6)));
    let request = match body {
        Some(b) => format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
            b.len()
        ),
        None => format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    };
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let raw = &buf[..];
    let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("bad response".into());
    };
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let rest = &raw[split + 4..];
    if !(head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2")) {
        let status = head.lines().next().unwrap_or("");
        return Err(format!("{status} {}", String::from_utf8_lossy(rest)));
    }
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        Ok(String::from_utf8_lossy(&dechunk(rest)).into_owned())
    } else {
        Ok(String::from_utf8_lossy(rest).into_owned())
    }
}

// ── spawning the crew ui server ────────────────────────────────────────────

struct Server {
    child: Child,
    port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        // The server was spawned as its own process-group leader, so
        // signalling the group takes down the whole tree with the window:
        // the node server, the agent CLIs it is running mid-round (claude,
        // agy, codex…) and anything they spawned. Graceful SIGTERM first,
        // then force it if the tree is still alive after two seconds.
        #[cfg(unix)]
        {
            let pgid = self.child.id() as i32;
            unsafe {
                libc::kill(-pgid, libc::SIGTERM);
            }
        }
        #[cfg(not(unix))]
        let _ = self.child.kill();

        for _ in 0..20 {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                _ => thread::sleep(Duration::from_millis(100)),
            }
        }

        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn cli_path() -> &'static str {
    // desktop/../src/cli.ts, resolved at compile time from the manifest dir.
    concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts")
}

fn spawn_server(repo: &str) -> Result<Server, String> {
    // New process group: killing the group on window close also kills the
    // agent CLIs the server spawns mid-run instead of orphaning them.
    #[cfg(unix)]
    let mut command = {
        use std::os::unix::process::CommandExt;
        let mut command = Command::new("node");
        command.process_group(0);
        command
    };
    #[cfg(not(unix))]
    let mut command = Command::new("node");

    let mut child = command
        .arg(cli_path())
        .args(["serve", "--port", "0"])
        .current_dir(repo)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("could not run `node` (is it installed?): {e}"))?;

    // The server prints one JSON line with the URL, then keeps talking to
    // stdout (round logs). Read the line we need, then keep draining so the
    // pipe never fills and blocks the server.
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "no stdout".to_string())?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if let Some(p) = v.get("port").and_then(|p| p.as_u64()) {
                    let _ = tx.send(p as u16);
                }
            }
        }
    });

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut port: Option<u16> = None;
    while Instant::now() < deadline {
        if let Ok(p) = rx.try_recv() {
            port = Some(p);
            break;
        }
        if let Ok(Some(_)) = child.try_wait() {
            return Err("crew ui exited before printing its URL".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    let Some(port) = port else {
        return Err("crew ui did not report a port in 20s".into());
    };
    Ok(Server { child, port })
}

// ── the app ────────────────────────────────────────────────────────────────

#[derive(PartialEq, Clone, Copy, Debug)]
enum Tab {
    Board,
    Report,
    Changes,
}

const ROUNDS: [u64; 3] = [2, 4, 6];

struct AppUi {
    /// Owned for its Drop: closing the window kills the whole server tree.
    #[allow(dead_code)]
    server: Server,
    port: u16,
    state: State,
    selected: Option<String>,
    /// "New chat": show the empty composer even though the server has runs.
    new_thread: bool,
    tab: Tab,
    /// The right-hand pane (board, report, changes) is open.
    panel_open: bool,
    draft: String,
    turns: usize,
    /// The mode a run started from the composer will begin in.
    starts_planning: bool,
    composer_focus: FocusHandle,
    /// Sidebar search: filters the run list by goal or id.
    search: String,
    search_focus: FocusHandle,
    /// Sidebar: reveal every settled run instead of the eight most recent.
    settled_open: bool,
    /// macOS can restore a stale frame; the first render forces ours once.
    sized: bool,
    dirty: Arc<AtomicBool>,
}

impl AppUi {
    fn new(cx: &mut Context<Self>, server: Server) -> Self {
        let port = server.port;
        Self {
            server,
            port,
            state: State {
                offline: true,
                ..State::default()
            },
            selected: None,
            new_thread: false,
            tab: Tab::Board,
            panel_open: true,
            draft: String::new(),
            turns: 1,
            starts_planning: false,
            composer_focus: cx.focus_handle(),
            search: String::new(),
            search_focus: cx.focus_handle(),
            settled_open: false,
            sized: false,
            dirty: Arc::new(AtomicBool::new(true)),
        }
    }

    /// The run on screen, unless "New chat" cleared it.
    fn shown_run(&self) -> Option<&RunDetail> {
        if self.new_thread {
            None
        } else {
            self.state.run.as_ref()
        }
    }

    /// The composer's one action. While the crew is working, what you type
    /// goes into their chat (everyone, or one peer with "@name ..."); with
    /// nobody working, it is the goal of a new run.
    fn send(&mut self, cx: &mut Context<Self>) {
        let text = self.draft.trim().to_string();
        if text.is_empty() {
            return;
        }
        let live = self
            .shown_run()
            .filter(|_| self.state.active)
            .map(|r| (r.id.clone(), r.members.clone()));
        let (path, body) = match live {
            Some((run, members)) => {
                let (to, said) = split_mention(&text, &members);
                if said.is_empty() {
                    return;
                }
                ("/api/say", json!({ "to": to, "body": said, "run": run }).to_string())
            }
            None => {
                if self.state.active || self.state.members_cfg.is_empty() {
                    return;
                }
                self.state.active = true; // optimistic: the composer flips to chat
                self.new_thread = false;
                self.selected = None;
                let mode = if self.starts_planning { "plan" } else { "work" };
                (
                    "/api/runs",
                    json!({ "goal": text, "maxTurns": ROUNDS[self.turns], "mode": mode }).to_string(),
                )
            }
        };
        self.draft.clear();
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", path, Some(&body)) })
                .await;
            dirty.store(true, Ordering::Relaxed);
        })
        .detach();
        cx.notify();
    }

    /// POST a mode switch: the same run keeps its peer conversations and the
    /// next round picks the new mode up.
    fn post_mode(&mut self, next: &'static str, run: Option<String>, cx: &mut Context<Self>) {
        let payload = json!({ "mode": next, "run": run }).to_string();
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", "/api/mode", Some(&payload)) })
                .await;
            dirty.store(true, Ordering::Relaxed);
        })
        .detach();
        // Optimistic: the chip flips immediately, the poller confirms it.
        if let Some(run) = self.state.run.as_mut() {
            run.mode = next.to_string();
        }
        cx.notify();
    }

    /// Text editing shared by the composer and the sidebar search: GPUI ships
    /// no input widget. Returns true when Enter was pressed.
    fn edit(target: &mut String, ev: &KeyDownEvent, cx: &mut Context<Self>) -> bool {
        let ks = &ev.keystroke;
        if ks.key == "enter" {
            return true;
        }
        if ks.modifiers.control || ks.modifiers.platform {
            if ks.key == "v" {
                if let Some(pasted) = cx.read_from_clipboard().and_then(|i| i.text()) {
                    target.push_str(&pasted);
                }
            }
        } else if ks.key == "escape" {
            target.clear();
        } else if ks.key == "backspace" {
            target.pop();
        } else if !ks.modifiers.alt {
            let ch = ks.key_char.clone().or_else(|| {
                (ks.key.chars().count() == 1).then(|| ks.key.clone())
            });
            if let Some(ch) = ch {
                target.push_str(&ch);
            }
        }
        cx.notify();
        false
    }

    fn handle_search(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        Self::edit(&mut self.search, ev, cx);
    }

    fn handle_typing(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        if Self::edit(&mut self.draft, ev, cx) {
            self.send(cx);
        }
    }

    // ── render pieces ──────────────────────────────────────────────────────

    /// T3's conversation header: repo tile, breadcrumb, status, panel icons.
    fn header(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let state = self.state.clone();
        let st = &state;
        let active = state.active;
        let repo_name = std::path::Path::new(&st.repo)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| st.repo.clone());
        let repo_initials: String = repo_name.chars().take(2).collect::<String>().to_lowercase();
        let shown = self.shown_run().cloned();
        let has_run = shown.is_some();
        let panel_open = self.panel_open;
        let goal = shown
            .as_ref()
            .map(|r| r.goal.clone())
            .unwrap_or_else(|| "New chat".into());
        let round = shown
            .as_ref()
            .map(|r| r.turns.iter().map(|t| t.n).max().unwrap_or(0))
            .unwrap_or(0);
        let money = shown.as_ref().and_then(|r| match (r.spend.calls, r.spend.cost_usd) {
            (0, _) => None,
            (_, Some(cost)) => Some(format!("${:.2}", cost)),
            (calls, None) => Some(format!("{} call(s)", calls)),
        });
        let (label, color) = if st.offline {
            ("offline".to_string(), ERROR)
        } else if !has_run {
            (String::new(), MUTED)
        } else if st.active {
            ("working".to_string(), WARNING)
        } else {
            match shown.as_ref().map(|r| r.status.clone()) {
                Some(s) if s == "done" => ("done".to_string(), GOOD),
                Some(s) => (s, MUTED),
                None => (String::new(), MUTED),
            }
        };

        div()
            .id("header")
            .flex()
            .items_center()
            .gap_2()
            .h(px(44.))
            .px_4()
            .flex_shrink_0()
            .on_mouse_down(
                gpui::MouseButton::Left,
                |_: &gpui::MouseDownEvent, window: &mut Window, _| window.start_window_move(),
            )
            .child(
                div()
                    .size_4()
                    .rounded_sm()
                    .bg(RAISED)
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(8.5))
                    .text_color(MUTED)
                    .child(repo_initials),
            )
            .child(div().text_size(px(12.5)).text_color(MUTED).child(repo_name))
            .child(div().text_size(px(12.5)).text_color(rgba(0xffffff, 0.22)).child("/"))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(13.))
                    .text_color(if has_run { TEXT } else { MUTED })
                    .child(goal),
            )
            .when(!label.is_empty(), |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .text_size(px(11.))
                        .text_color(MUTED)
                        .child(
                            div()
                                .size(px(5.))
                                .rounded_full()
                                .bg(color)
                                .with_animation(
                                    "status-dot",
                                    Animation::new(Duration::from_millis(1200))
                                        .repeat()
                                        .with_easing(ease_in_out),
                                    move |el, delta| {
                                        el.opacity(if active { 0.30 + 0.70 * delta } else { 1.0 })
                                    },
                                ),
                        )
                        .child(label.clone())
                        .when_some(money.clone(), |el, money| el.child(format!("· {money}")))
                        .when(round > 0, |el| el.child(format!("· round {round}")))
                        .when_some(run_ended_time(shown.as_ref()), |el, ended| {
                            el.child(format!("· {ended}"))
                        }),
                )
            })
            .when_some(shown.clone().filter(|_| active), |el, run| {
                let planning = run.mode == "plan";
                let next: &'static str = if planning { "work" } else { "plan" };
                let run_id = run.id.clone();
                el.child(
                    div()
                        .id("mode-chip")
                        .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                            ui.post_mode(next, Some(run_id.clone()), cx);
                        }))
                        .px_2()
                        .py_1()
                        .rounded_md()
                        .text_size(px(11.))
                        .text_color(if planning { ACCENT_SOFT } else { MUTED })
                        .hover(|el| el.bg(RAISED))
                        .child(format!("{} ⇄ {next}", run.mode)),
                )
            })
            .when(has_run, |el| {
                el.child(
                    div()
                        .id("panel-toggle")
                        .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                            ui.panel_open = !ui.panel_open;
                            cx.notify();
                        }))
                        .px_2()
                        .py_1()
                        .rounded_md()
                        .text_size(px(11.5))
                        .text_color(if panel_open { TEXT } else { MUTED })
                        .hover(|el| el.bg(RAISED))
                        .child("Board"),
                )
            })
    }

    /// T3's sidebar: title bar over the traffic lights, search, recent runs,
    /// a "Settled N" row at the foot and the icon row.
    fn sidebar(&self, cx: &Context<Self>, _window: &Window) -> impl IntoElement {
        let st = &self.state;
        let current = self.shown_run().map(|r| r.id.clone());
        let repo_name = std::path::Path::new(&st.repo)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| st.repo.clone());
        let repo_initials: String = repo_name.chars().take(2).collect::<String>().to_lowercase();

        let query = self.search.trim().to_lowercase();
        let keep = |r: &&RunBrief| {
            query.is_empty()
                || r.goal.to_lowercase().contains(&query)
                || r.id.to_lowercase().contains(&query)
        };
        let all: Vec<&RunBrief> = st.runs.iter().filter(keep).collect();
        let shown: Vec<&RunBrief> = if self.settled_open || !query.is_empty() {
            all.clone()
        } else {
            all.iter().take(8).cloned().collect()
        };
        let hidden = all.len().saturating_sub(shown.len());

        let mut rows: Vec<gpui::AnyElement> = Vec::new();
        for run in &shown {
            let id = run.id.clone();
            let on = Some(&run.id) == current.as_ref();
            rows.push(
                div()
                    .id(SharedString::from(format!("run-{}", run.id)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.new_thread = false;
                        ui.selected = Some(id.clone());
                        ui.dirty.store(true, Ordering::Relaxed);
                        cx.notify();
                    }))
                    .mx_1()
                    .px_2()
                    .py_2()
                    .mb_1()
                    .rounded_lg()
                    .bg(if on { SELECTED } else { CLEAR })
                    .hover(|el| el.bg(RAISED))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .size_4()
                                    .rounded_sm()
                                    .bg(RAISED)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(8.5))
                                    .text_color(MUTED)
                                    .child(repo_initials.clone()),
                            )
                            .child(div().text_size(px(11.5)).text_color(MUTED).child(repo_name.clone()))
                            .child(div().flex_1())
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(MUTED)
                                    .child(relative_time(&run.started_at)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(div().flex_1().min_w_0().truncate().text_size(px(13.5)).text_color(TEXT).child(run.goal.clone()))
                            .when(run.status == "running", |el| {
                                el.child(div().size(px(6.)).rounded_full().bg(WARNING))
                            }),
                    )
                    .into_any_element(),
            );
        }
        if rows.is_empty() {
            rows.push(
                div()
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child(if self.search.is_empty() { "no runs yet" } else { "nothing matches" })
                    .into_any_element(),
            );
        }
        if hidden > 0 {
            rows.push(
                div()
                    .id("settled-toggle")
                    .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                        ui.settled_open = !ui.settled_open;
                        cx.notify();
                    }))
                    .mx_1()
                    .px_2()
                    .py_2()
                    .mt_1()
                    .rounded_lg()
                    .hover(|el| el.bg(RAISED))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(div().text_size(px(12.)).text_color(MUTED).child("Settled"))
                    .child(div().text_size(px(11.)).text_color(MUTED).child(hidden.to_string()))
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(MUTED)
                            .child(if self.settled_open { "‹" } else { "›" }),
                    )
                    .into_any_element(),
            );
        }

        let search_focus = self.search_focus.clone();
        let search_text = if self.search.is_empty() {
            "Search".to_string()
        } else {
            self.search.clone()
        };
        let search_color = if self.search.is_empty() { MUTED } else { TEXT };

        // macOS hides the system bar and the traffic lights float over the
        // sidebar, so the app draws that row. Windows and Linux keep their own
        // title bar, and a second one would only cost vertical space.
        let title_row = div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .h(px(44.))
                    .pl(px(TITLE_INSET))
                    .pr_3()
                    .flex_shrink_0()
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        |_: &gpui::MouseDownEvent, window: &mut Window, _| window.start_window_move(),
                    )
                    .child(div().text_size(px(13.5)).text_color(TEXT).child("crew"))
                    .child(div().flex_1());

        div()
            .id("sidebar")
            .flex()
            .flex_col()
            .w(px(250.))
            .flex_shrink_0()
            .bg(SIDEBAR_BG)
            .when(cfg!(target_os = "macos"), |el| el.child(title_row))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .pb_2()
                    .child(
                        div()
                            .id("search")
                            .flex()
                            .items_center()
                            .gap_2()
                            .flex_1()
                            .px_2()
                            .py_1()
                            .rounded_lg()
                            .track_focus(&search_focus)
                            .on_mouse_down(
                                gpui::MouseButton::Left,
                                cx.listener(move |_, _: &gpui::MouseDownEvent, window, cx| {
                                    window.focus(&search_focus, cx);
                                }),
                            )
                            .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| ui.handle_search(ev, cx)))
                            .child(div().text_size(px(12.)).text_color(MUTED).child("⌕"))
                            .child(
                                div()
                                    .flex_1()
                                    .text_size(px(12.5))
                                    .text_color(search_color)
                                    .child(search_text),
                            )
                    )
                    .child(
                        div()
                            .id("new-chat")
                            .on_click(cx.listener(|ui, _: &ClickEvent, window, cx| {
                                ui.new_thread = true;
                                ui.selected = None;
                                window.focus(&ui.composer_focus, cx);
                                cx.notify();
                            }))
                            .px_2()
                            .py_1()
                            .rounded_lg()
                            .text_size(px(12.))
                            .text_color(MUTED)
                            .hover(|el| el.bg(RAISED).text_color(TEXT))
                            .child("+ New"),
                    ),
            )
            .child(div().id("run-list").flex_1().min_h_0().overflow_y_scroll().children(rows))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .px_3()
                    .py_3()
                    .flex_shrink_0()
                    .border_t_1()
                    .border_color(BORDER)
                    .child(div().text_size(px(11.)).text_color(MUTED).mb_1().child("Your crew"))
                    .children(st.members_cfg.iter().map(|m| {
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(avatar(&m.name, &m.provider, 18.))
                            .child(div().text_size(px(12.5)).text_color(TEXT).child(m.name.clone()))
                            .child(div().text_size(px(11.)).text_color(MUTED).child(m.provider.clone()))
                            .into_any_element()
                    }))
                    .when(st.members_cfg.is_empty(), |el| {
                        el.child(div().text_size(px(12.)).text_color(MUTED).child("nobody yet: run crew init"))
                    }),
            )
    }

    /// The run's tasks as plain sections, the way T3 lists surfaces in a pane.
    fn board(&self) -> impl IntoElement {
        let Some(run) = &self.state.run else {
            return div()
                .id("board")
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .p_6()
                .text_size(px(12.5))
                .text_color(MUTED)
                .child(
                    self.state
                        .hint
                        .clone()
                        .unwrap_or_else(|| "no run selected".into()),
                );
        };
        let open: Vec<&Task> = run
            .tasks
            .iter()
            .filter(|t| t.status != "done" && t.assignee.is_none())
            .collect();
        let working: Vec<&Task> = run
            .tasks
            .iter()
            .filter(|t| t.status != "done" && t.assignee.is_some())
            .collect();
        let done: Vec<&Task> = run.tasks.iter().filter(|t| t.status == "done").collect();

        let sections: [(&str, Vec<&Task>); 3] = [
            ("Unclaimed", open),
            ("In progress", working),
            ("Done", done),
        ];
        let mut blocks: Vec<gpui::AnyElement> = Vec::new();
        if run.tasks.is_empty() {
            blocks.push(
                div()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("no tasks on the board yet")
                    .into_any_element(),
            );
        }
        for (title, tasks) in sections {
            if tasks.is_empty() {
                continue;
            }
            let mut cards: Vec<gpui::AnyElement> = Vec::new();
            for task in &tasks {
                let claimed = task.assignee.is_some() && task.status != "done";
                let card = div()
                    .id(SharedString::from(format!("task-{}", task.id)))
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_3()
                    .mb_2()
                    .bg(SURFACE)
                    .border_1()
                    .border_color(if claimed {
                        member_color(task.assignee.as_deref().unwrap_or(""))
                    } else {
                        BORDER
                    })
                    .rounded_xl()
                    .hover(|el| el.bg(RAISED))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .font_family("monospace")
                                    .text_color(ACCENT_SOFT)
                                    .child(format!("#{}", task.id)),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .text_right()
                                    .text_size(px(11.))
                                    .text_color(MUTED)
                                    .child(task.assignee.clone().unwrap_or_else(|| "nobody".into())),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(12.5))
                            .text_color(TEXT)
                            .child(task.title.clone()),
                    )
                    .when_some(task.result.clone(), |el, result| {
                        el.child(div().text_size(px(11.5)).text_color(MUTED).child(result))
                    });
                let card = if task.status == "done" {
                    card.opacity(0.65)
                } else {
                    card
                };
                cards.push(card.into_any_element());
            }
            blocks.push(
                div()
                    .id(SharedString::from(format!("section-{}", title)))
                    .flex()
                    .flex_col()
                    .mb_4()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .mb_2()
                            .child(div().text_size(px(11.)).text_color(MUTED).child(title.to_string()))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgba(0xffffff, 0.30))
                                    .child(tasks.len().to_string()),
                            ),
                    )
                    .children(cards)
                    .into_any_element(),
            );
        }

        div()
            .id("board")
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .children(blocks)
    }

    /// The side pane: the run's board, report and working-tree diff.
    fn right_panel(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let st = self.state.clone();
        let run = st.run.clone().unwrap_or_default();

        // Surface tabs: board first, like T3's pane lists its surfaces.
        let tabs = [
            (Tab::Board, format!("Board ({})", run.tasks.len())),
            (Tab::Report, "Report".to_string()),
            (Tab::Changes, "Changes".to_string()),
        ];
        let tab_row = div()
            .id("tabs")
            .flex()
            .gap_1()
            .px_3()
            .pt_2()
            .pb_2()
            .flex_shrink_0()
            .children(tabs.iter().map(|(tab, label)| {
                let this_tab = *tab;
                let label = label.clone();
                let on = self.tab == this_tab;
                div()
                    .id(SharedString::from(format!("tab-{:?}", this_tab)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.tab = this_tab;
                        cx.notify();
                    }))
                    .px_2()
                    .py_1()
                    .text_size(px(12.))
                    .text_color(if on { TEXT } else { MUTED })
                    .when(on, |el| el.bg(RAISED).rounded_md())
                    .child(label)
                    .into_any_element()
            }));

        let content = match self.tab {
            Tab::Board => self.board().into_any_element(),
            Tab::Report => markdown(&st.report).into_any_element(),
            Tab::Changes => changes(&st),
        };

        div()
            .id("right")
            .flex()
            .flex_col()
            .w(px(380.))
            .min_w(px(320.))
            .flex_shrink_0()
            .bg(CANVAS)
            .border_l_1()
            .border_color(BORDER)
            .child(div().h(px(44.)).flex_shrink_0().flex().items_end().child(tab_row))
            .child(
                div()
                    .id("pane")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px_3()
                    .pb_3()
                    .child(content),
            )
    }

    /// The group chat: your goal and messages on the right, and every peer on
    /// the left under its own name and icon: what it did each round and what
    /// it told a teammate (or you). One stream, in the order it happened.
    fn timeline(&self, run: &RunDetail) -> impl IntoElement {
        let provider_of = |name: &str| -> String {
            self.state
                .members_cfg
                .iter()
                .find(|m| m.name == name)
                .map(|m| m.provider.clone())
                .unwrap_or_default()
        };

        let mut items: Vec<gpui::AnyElement> = vec![you_bubble(&run.goal, None)];
        for entry in chat_entries(run) {
            items.push(match entry {
                Entry::You { body, to } => you_bubble(&body, to.as_deref()),
                Entry::Said { from, to, task, body } => {
                    let tag = if to == "human" { "asks you".to_string() } else { format!("→ {to}") };
                    peer_row(&from, &provider_of(&from), tag, task, &body, to == "human", false)
                }
                Entry::Did { member, n, summary, error } => {
                    let (text, failed) = match (summary, error) {
                        (_, Some(e)) => (e, true),
                        (Some(s), None) => (s, false),
                        (None, None) => ("took a turn".to_string(), false),
                    };
                    peer_row(&member, &provider_of(&member), format!("round {n}"), None, &text, false, failed)
                }
            });
        }

        if self.state.active && run.status == "running" {
            items.push(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .py_3()
                    .pl(px(36.))
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child(div().size(px(6.)).rounded_full().bg(WARNING).with_animation(
                        "working-dot",
                        Animation::new(Duration::from_millis(1100)).repeat().with_easing(ease_in_out),
                        |el, delta| el.opacity(0.3 + 0.7 * delta),
                    ))
                    .child("the crew is working…")
                    .into_any_element(),
            );
        }

        div().flex().flex_col().gap_1().children(items)
    }

    fn composer(&mut self, cx: &mut Context<Self>, window: &Window) -> impl IntoElement {
        let st = &self.state;
        let live = st.active && self.shown_run().is_some();
        let no_members = st.members_cfg.is_empty();
        let focus = self.composer_focus.clone();
        let focused = focus.is_focused(window);

        let placeholder = if no_members {
            "add members to crew.json first (crew init)"
        } else if live {
            "Message the crew — @name to talk to one of them"
        } else if st.active {
            "the crew is busy on another run"
        } else {
            "What should the crew build?"
        };
        let (shown, shown_color) = if self.draft.is_empty() {
            (placeholder.to_string(), MUTED)
        } else {
            (self.draft.clone(), TEXT)
        };
        let can_send = !self.draft.trim().is_empty() && !no_members && (live || !st.active);

        let input = div()
            .id("composer-input")
            .flex()
            .items_center()
            .track_focus(&focus)
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(move |_, _: &gpui::MouseDownEvent, window, cx| {
                    window.focus(&focus, cx);
                }),
            )
            .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| ui.handle_typing(ev, cx)))
            .min_h(px(44.))
            .cursor(gpui::CursorStyle::IBeam)
            .child(
                div()
                    .flex()
                    .items_center()
                    .min_w_0()
                    .child(div().text_size(px(14.)).text_color(shown_color).child(shown))
                    .child(caret(focused, "caret-composer")),
            );

        // The team sits where T3 puts the model picker: click one to address it.
        let team = st.members_cfg.iter().map(|m| {
            let name = m.name.clone();
            div()
                .id(SharedString::from(format!("mention-{}", m.name)))
                .on_click(cx.listener(move |ui, _: &ClickEvent, window, cx| {
                    ui.draft = format!("@{name} {}", ui.draft.trim_start());
                    window.focus(&ui.composer_focus, cx);
                    cx.notify();
                }))
                .flex()
                .items_center()
                .gap_1()
                .px_2()
                .py_1()
                .rounded_md()
                .hover(|el| el.bg(RAISED))
                .child(avatar(&m.name, &m.provider, 16.))
                .child(div().text_size(px(12.)).text_color(TEXT).child(m.name.clone()))
                .into_any_element()
        });

        let seg = |id: &'static str, label: String, on: bool| {
            div()
                .id(id)
                .px_2()
                .py_1()
                .rounded_md()
                .text_size(px(12.))
                .text_color(if on { TEXT } else { MUTED })
                .when(on, |el| el.bg(RAISED))
                .hover(|el| el.text_color(TEXT))
                .child(label)
        };

        div()
            .id("composer")
            .flex()
            .flex_col()
            .px_3()
            .pt_1()
            .pb_2()
            .bg(SURFACE)
            .border_1()
            .border_color(if focused { BORDER2 } else { BORDER })
            .rounded_2xl()
            .child(input)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .children(team)
                    .child(div().flex_1())
                    // Only a new run takes these: plan (propose and debate) or
                    // work (claim and execute), and how many rounds at most.
                    .when(!live, |el| {
                        el.child(seg("mode-plan", "Plan".into(), self.starts_planning).on_click(cx.listener(
                            |ui, _: &ClickEvent, _, cx| {
                                ui.starts_planning = true;
                                cx.notify();
                            },
                        )))
                        .child(seg("mode-work", "Work".into(), !self.starts_planning).on_click(cx.listener(
                            |ui, _: &ClickEvent, _, cx| {
                                ui.starts_planning = false;
                                cx.notify();
                            },
                        )))
                        .child(
                            seg("rounds", format!("{} rounds", ROUNDS[self.turns]), false)
                                .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                    ui.turns = (ui.turns + 1) % ROUNDS.len();
                                    cx.notify();
                                })),
                        )
                    })
                    .child(
                        div()
                            .id("send")
                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| ui.send(cx)))
                            .ml_1()
                            .size_8()
                            .rounded_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(if can_send { WHITE } else { RAISED })
                            .text_color(if can_send { CANVAS } else { MUTED })
                            .text_size(px(14.))
                            .child("↑"),
                    ),
            )
    }
}

impl Render for AppUi {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // AppKit may restore an old frame and hand us a sliver of a window.
        if !self.sized {
            self.sized = true;
            // A window opened from a shell may never activate, and AppKit
            // leaves its open animation frozen at thumbnail size.
            window.activate_window();
            if window.viewport_size().width < px(900.) || window.viewport_size().height < px(600.) {
                window.resize(size(px(1280.), px(832.)));
            }
        }
        let sidebar = self.sidebar(cx, window);
        let header = self.header(cx);
        let composer = self.composer(cx, window);
        let right = self.right_panel(cx);
        let run = self.shown_run().cloned();
        let has_run = run.is_some();
        let show_panel = has_run && self.panel_open;

        let body = match &run {
            Some(run) => {
                let conversation = div()
                    .id("conversation")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(
                        div().flex().justify_center().child(
                            div()
                                .w_full()
                                .max_w(px(820.))
                                .px_6()
                                .py_4()
                                .child(self.timeline(run)),
                        ),
                    )
                    .into_any_element();
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_h_0()
                    .child(conversation)
                    .child(
                        div().flex_shrink_0().flex().justify_center().child(
                            div()
                                .w_full()
                                .max_w(px(820.))
                                .px_6()
                                .pb_4()
                                .child(composer),
                        ),
                    )
                    .into_any_element()
            }
            None => {
                let st = &self.state;
                let peers = st.members_cfg.len();
                let repo_name = std::path::Path::new(&st.repo)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| st.repo.clone());
                div()
                    .id("empty-state")
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .px_6()
                    .child(
                        div()
                            .text_size(px(30.))
                            .text_color(TEXT)
                            .child(format!("What should the crew build in {repo_name}?")),
                    )
                    .child(
                        div()
                            .mt_2()
                            .text_size(px(13.))
                            .text_color(MUTED)
                            .child("every AI below reads the repo, splits the work and talks it through here"),
                    )
                    .child(div().w_full().max_w(px(680.)).mt_8().child(composer))
                    .child(
                        div()
                            .w_full()
                            .max_w(px(680.))
                            .mt_3()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(11.))
                            .text_color(MUTED)
                            .child(format!("{repo_name}"))
                            .child("·")
                            .child(format!("{peers} in the crew")),
                    )
                    .into_any_element()
            }
        };

        div()
            .id("root")
            .flex()
            .flex_row()
            .size_full()
            .bg(CANVAS)
            .text_color(TEXT)
            .child(sidebar)
            .child(
                div()
                    .id("centre")
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .bg(CANVAS)
                    .border_l_1()
                    .border_color(BORDER)
                    .child(header)
                    .child(body),
            )
            .when(show_panel, |el| el.child(right))
            .with_animation(
                "boot",
                Animation::new(Duration::from_millis(240)).with_easing(ease_out),
                |el, delta| el.opacity(delta),
            )
    }
}

impl Drop for AppUi {
    fn drop(&mut self) {
        // The window is gone; dropping the Server field kills the whole
        // process group (see Server::drop).
    }
}

// ── small render helpers ───────────────────────────────────────────────────

/// "now", "15m", "2h", "1d": the run row's right-hand label, like T3's.
fn relative_time(started_at: &str) -> String {
    let Ok(when) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return String::new();
    };
    let now = when.as_secs() as i64;
    // "2026-12-13T06:25:14.900Z"
    let days = days_from_civil(
        text_num(started_at, 0, 4),
        text_num(started_at, 5, 2),
        text_num(started_at, 8, 2),
    );
    let at = days * 86_400 + text_num(started_at, 11, 2) * 3600 + text_num(started_at, 14, 2) * 60;
    let delta = (now - at).max(0);
    if delta < 60 {
        "now".to_string()
    } else if delta < 3600 {
        format!("{}m", delta / 60)
    } else if delta < 86_400 {
        format!("{}h", delta / 3600)
    } else {
        format!("{}d", delta / 86_400)
    }
}

fn text_num(iso: &str, start: usize, len: usize) -> i64 {
    iso.get(start..start + len).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0)
}

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[allow(dead_code)]
fn short_run_id(id: &str) -> String {
    // "2026-12-13_05-02-11" → "12-13 05-02"
    id.replace('_', " ").chars().skip(5).collect()
}

/// HH:MM of the run's end, for the status chip.
fn run_ended_time(run: Option<&RunDetail>) -> Option<String> {
    let ended = run?.ended_at.as_str();
    let time = ended.get(11..16)?;
    (!time.is_empty()).then(|| time.to_string())
}

/// The blinking caret for the hand-rolled text fields. GPUI ships no input
/// widget, so the caret is a thin quad that toggles opacity every cycle.
/// It only shows while the field is focused, like a native caret.
fn caret(focused: bool, id: impl Into<gpui::ElementId>) -> gpui::AnyElement {
    if !focused {
        return div().into_any_element();
    }
    div()
        .w(px(1.5))
        .h(px(15.))
        .bg(TEXT)
        .with_animation(
            id,
            Animation::new(Duration::from_millis(1100))
                .repeat()
                .with_easing(ease_in_out),
            |el, progress| el.opacity(if progress < 0.5 { 1.0 } else { 0.0 }),
        )
        .into_any_element()
}

/// Minimal markdown for the report: #/## headings, - lists, ``` fences.
fn markdown(src: &str) -> impl IntoElement {
    if src.is_empty() {
        return div()
            .py_2()
            .text_size(px(12.))
            .text_color(MUTED)
            .child("no report yet");
    }
    let mut blocks: Vec<gpui::AnyElement> = Vec::new();
    let mut in_code = false;
    let mut code = String::new();
    for line in src.lines() {
        if line.starts_with("```") {
            if in_code {
                blocks.push(
                    div()
                        .p_2()
                        .mb_2()
                        .bg(CANVAS)
                        .border_1()
                        .border_color(BORDER)
                        .rounded_md()
                        .text_size(px(11.5))
                        .font_family("monospace")
                        .child(code.clone())
                        .into_any_element(),
                );
            }
            in_code = !in_code;
            code.clear();
            continue;
        }
        if in_code {
            code.push_str(line);
            code.push('\n');
            continue;
        }
        let t = line.trim();
        if t.starts_with("## ") {
            blocks.push(
                div()
                    .mt_3()
                    .mb_1()
                    .text_size(px(10.5))
                    .font_family("monospace")
                    .text_color(MUTED)
                    .child(t[3..].to_uppercase())
                    .into_any_element(),
            );
        } else if t.starts_with("# ") {
            blocks.push(
                div()
                    .mb_2()
                    .text_size(px(15.))
                    .child(t[2..].to_string())
                    .into_any_element(),
            );
        } else if t.starts_with("- ") {
            blocks.push(
                div()
                    .flex()
                    .gap_1()
                    .text_size(px(12.5))
                    .child(div().text_color(ACCENT_SOFT).child("·"))
                    .child(div().child(t[2..].to_string()))
                    .into_any_element(),
            );
        } else if t.is_empty() {
            // paragraph break
        } else {
            blocks.push(
                div()
                    .text_size(px(12.5))
                    .child(t.to_string())
                    .into_any_element(),
            );
        }
    }
    div().flex().flex_col().children(blocks)
}

/// The working-tree diff, colored per line, with the peers' branches above it.
fn changes(st: &State) -> gpui::AnyElement {
    let mut content: Vec<gpui::AnyElement> = Vec::new();

    // The run's branches, when peers work in their own worktrees.
    let trees = st.run.as_ref().map(|r| r.worktrees.clone()).unwrap_or_default();
    if !trees.is_empty() {
        let list = trees
            .iter()
            .map(|w| format!("{} → {}", w.member, w.branch))
            .collect::<Vec<_>>()
            .join(" · ");
        content.push(
            div()
                .mb_2()
                .text_size(px(11.))
                .text_color(MUTED)
                .child(format!(
                    "each peer works on its own branch: {list} — crew land merges them"
                ))
                .into_any_element(),
        );
    }

    let Some(d) = &st.diff else {
        if trees.is_empty() {
            content.push(
                div()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("not a git repository")
                    .into_any_element(),
            );
        }
        return div().flex().flex_col().children(content).into_any_element();
    };
    let mut parts: Vec<String> = Vec::new();
    if !d.stat.is_empty() {
        parts.push(d.stat.clone());
    }
    if !d.untracked.is_empty() {
        parts.push(format!("untracked:\n{}", d.untracked));
    }
    if !d.patch.is_empty() {
        parts.push(d.patch.clone());
    }
    let body = parts.join("\n\n");
    if body.is_empty() {
        if trees.is_empty() {
            content.push(
                div()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("nothing changed in the working tree")
                    .into_any_element(),
            );
        }
        return div().flex().flex_col().children(content).into_any_element();
    }
    for line in body.lines() {
        let color = if line.starts_with('+') {
            GOOD
        } else if line.starts_with('-') {
            ERROR
        } else if line.starts_with('@') {
            ACCENT_SOFT
        } else if line.starts_with("untracked:") || line.contains('|') {
            MUTED
        } else {
            rgb(0xb9b9b9)
        };
        content.push(
            div()
                .text_size(px(11.))
                .font_family("monospace")
                .text_color(color)
                .child(line.to_string())
                .into_any_element(),
        );
    }
    if d.truncated {
        content.push(
            div()
                .mt_2()
                .text_size(px(11.))
                .text_color(MUTED)
                .child("diff truncated")
                .into_any_element(),
        );
    }
    div()
        .flex()
        .flex_col()
        .id("diff")
        .overflow_x_scroll()
        .children(content)
        .into_any_element()
}

// ── chat pieces ────────────────────────────────────────────────────────────

/// One line of the group chat.
enum Entry {
    /// You wrote it; `to` is one peer, or None when the whole crew got it.
    You { body: String, to: Option<String> },
    /// A peer wrote to a teammate, or to you ("human").
    Said { from: String, to: String, task: Option<i64>, body: String },
    /// A peer's turn ended: what it reports having done, or why it failed.
    Did { member: String, n: i64, summary: Option<String>, error: Option<String> },
}

/// Messages and turns merged by time. A message you sent to everyone is
/// stored once per peer; the chat shows it once.
fn chat_entries(run: &RunDetail) -> Vec<Entry> {
    let mut timed: Vec<(String, Entry)> = Vec::new();
    let mut i = 0;
    while i < run.messages.len() {
        let m = &run.messages[i];
        if m.from == "you" {
            let mut j = i + 1;
            while j < run.messages.len() && run.messages[j].from == "you" && run.messages[j].body == m.body {
                j += 1;
            }
            let to = (j - i == 1 && run.members.len() > 1).then(|| m.to.clone());
            timed.push((m.at.clone(), Entry::You { body: m.body.clone(), to }));
            i = j;
            continue;
        }
        timed.push((
            m.at.clone(),
            Entry::Said { from: m.from.clone(), to: m.to.clone(), task: m.task_id, body: m.body.clone() },
        ));
        i += 1;
    }
    for t in &run.turns {
        timed.push((
            t.at.clone(),
            Entry::Did { member: t.member.clone(), n: t.n, summary: t.summary.clone(), error: t.error.clone() },
        ));
    }
    // ISO timestamps sort as text; the stable sort keeps same-instant order.
    timed.sort_by(|a, b| a.0.cmp(&b.0));
    timed.into_iter().map(|(_, e)| e).collect()
}

/// The agent CLI's mark and colour, so each AI is recognisable at a glance.
fn provider_mark(provider: &str) -> (&'static str, gpui::Rgba) {
    match provider {
        "claude" => ("✳", hex_rgb(0xd97757)),
        "agy" | "gemini" => ("▲", hex_rgb(0x4f8ff7)),
        "codex" => ("◎", hex_rgb(0xe5e5e5)),
        "ollama" => ("◉", hex_rgb(0xb4b4b4)),
        _ => ("●", hex_rgb(0x8b8b8b)),
    }
}

fn avatar(name: &str, provider: &str, size: f32) -> gpui::AnyElement {
    let (mark, color) = provider_mark(provider);
    let color = if provider.is_empty() || provider == "custom" { member_color(name) } else { color };
    div()
        .size(px(size))
        .flex_shrink_0()
        .rounded_md()
        .bg(RAISED)
        .border_1()
        .border_color(BORDER)
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.55))
        .text_color(color)
        .child(mark)
        .into_any_element()
}

fn you_bubble(body: &str, to: Option<&str>) -> gpui::AnyElement {
    div()
        .flex()
        .flex_col()
        .items_end()
        .gap_1()
        .py_2()
        .child(
            div()
                .max_w(px(560.))
                .px_3()
                .py_2()
                .bg(hex_rgb(0x26272b))
                .rounded_xl()
                .text_size(px(13.5))
                .text_color(TEXT)
                .child(body.to_string()),
        )
        .when_some(to, |el, to| {
            el.child(div().text_size(px(11.)).text_color(MUTED).child(format!("to {to} only")))
        })
        .into_any_element()
}

/// A peer speaking: icon, name, what kind of line it is, then the text.
fn peer_row(
    name: &str,
    provider: &str,
    tag: String,
    task: Option<i64>,
    body: &str,
    to_you: bool,
    failed: bool,
) -> gpui::AnyElement {
    div()
        .flex()
        .items_start()
        .gap_3()
        .py_2()
        .child(avatar(name, provider, 24.))
        .child(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .flex_1()
                .min_w_0()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(TEXT)
                                .child(name.to_string()),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(if to_you { WARNING } else { MUTED })
                                .child(tag),
                        )
                        .when_some(task, |el, id| {
                            el.child(
                                div()
                                    .px_1()
                                    .rounded_sm()
                                    .bg(RAISED)
                                    .text_size(px(11.))
                                    .text_color(ACCENT_SOFT)
                                    .child(format!("#{id}")),
                            )
                        }),
                )
                .child(
                    div()
                        .text_size(px(13.5))
                        .text_color(if failed { ERROR } else { TEXT })
                        .when(to_you, |el| {
                            el.px_3().py_2().rounded_lg().border_1().border_color(rgba(0xfbbf24, 0.35))
                        })
                        .child(body.to_string()),
                ),
        )
        .into_any_element()
}

/// "@name rest" goes to that peer alone; anything else goes to everyone.
fn split_mention(text: &str, members: &[String]) -> (String, String) {
    if let Some(rest) = text.strip_prefix('@') {
        let (name, said) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
        if members.iter().any(|m| m == name) {
            return (name.to_string(), said.trim().to_string());
        }
    }
    ("all".to_string(), text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_pick_one_peer_or_everyone() {
        let members = vec!["claude".to_string(), "gemini".to_string()];
        assert_eq!(split_mention("@gemini check the tests", &members), ("gemini".into(), "check the tests".into()));
        assert_eq!(split_mention("@nobody hi", &members), ("all".into(), "@nobody hi".into()));
        assert_eq!(split_mention("ship it", &members), ("all".into(), "ship it".into()));
    }

    #[test]
    fn a_message_to_everyone_shows_once_and_turns_interleave() {
        let msg = |from: &str, to: &str, body: &str, at: &str| Message {
            from: from.into(), to: to.into(), task_id: None, body: body.into(), at: at.into(),
        };
        let run = RunDetail {
            members: vec!["a".into(), "b".into()],
            messages: vec![
                msg("you", "a", "go", "2026-01-01T00:00:02Z"),
                msg("you", "b", "go", "2026-01-01T00:00:02Z"),
                msg("a", "b", "done #1", "2026-01-01T00:00:04Z"),
            ],
            turns: vec![Turn { member: "b".into(), n: 1, summary: Some("wrote it".into()), error: None, at: "2026-01-01T00:00:03Z".into() }],
            ..RunDetail::default()
        };
        let e = chat_entries(&run);
        assert_eq!(e.len(), 3);
        assert!(matches!(&e[0], Entry::You { to: None, .. }));
        assert!(matches!(&e[1], Entry::Did { member, .. } if member == "b"));
        assert!(matches!(&e[2], Entry::Said { from, .. } if from == "a"));
    }
}

// ── poller: fetch /api/state once a second off the UI thread ───────────────

fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

// ── entry ──────────────────────────────────────────────────────────────────

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let smoke = args.iter().any(|a| a == "--smoke");
    // Launched from Finder or `open -n`, argv is empty: CREW_REPO names the repo.
    let repo_arg = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .cloned()
        .or_else(|| std::env::var("CREW_REPO").ok())
        .unwrap_or_else(|| ".".into());
    let repo = std::fs::canonicalize(&repo_arg)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(repo_arg);

    let server = match spawn_server(&repo) {
        Ok(s) => s,
        Err(msg) => {
            if smoke {
                println!("SMOKE_FAIL {}", msg);
            } else {
                eprintln!("crew desktop: {}", msg);
            }
            std::process::exit(1);
        }
    };

    // Smoke mode: verify the server answers, then exit without a window.
    // Used by checks that must not open anything on the user's desktop.
    if smoke {
        match http(server.port, "GET", "/api/state", None) {
            Ok(body) if serde_json::from_str::<Value>(&body).is_ok() => {
                println!("SMOKE_OK port {}", server.port);
                drop(server); // Drop kills the child.
                std::process::exit(0);
            }
            Ok(_) => {
                println!("SMOKE_FAIL bad state payload");
                std::process::exit(1);
            }
            Err(e) => {
                println!("SMOKE_FAIL {}", e);
                std::process::exit(1);
            }
        }
    }

    let repo_name = std::path::Path::new(&repo)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let title: SharedString = format!("crew — {}", repo_name).into();

    gpui_platform::application().run(move |cx: &mut App| {
        // Bounds::centered asks the display, which can report nothing before
        // the app is active; centre the 1280x832 ourselves.
        let wanted = size(px(1280.), px(832.));
        let origin = cx
            .primary_display()
            .map(|display| {
                let frame = display.bounds();
                gpui::point(
                    frame.origin.x + (frame.size.width - wanted.width) / 2.,
                    frame.origin.y + (frame.size.height - wanted.height) / 2.,
                )
            })
            .unwrap_or_else(|| gpui::point(px(80.), px(60.)));
        let bounds = Bounds { origin, size: wanted };
        let port = server.port;
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                // T3 shape: the sidebar runs to the top edge and the app draws
                // its own title row, so the system bar is hidden but the
                // traffic lights stay, inset like T3's.
                titlebar: Some(TitlebarOptions {
                    title: Some(title.clone()),
                    appears_transparent: cfg!(target_os = "macos"),
                    traffic_light_position: None,
                }),
                // Three panes: below this the sidebar and the pane fight.
                window_min_size: Some(size(px(900.), px(640.))),
                // Linux groups the window under this name, which is what the
                // .desktop entry matches; on macOS we drag it ourselves.
                app_id: Some("crew".to_string()),
                app_owns_titlebar_drag: cfg!(target_os = "macos"),
                // macOS: created hidden, then shown by show_without_animation.
                show: !cfg!(target_os = "macos"),
                focus: !cfg!(target_os = "macos"),
                ..Default::default()
            },
            move |window, cx| {
                #[cfg(target_os = "macos")]
                show_without_animation(window);
                cx.new(move |cx| {
                    let ui = AppUi::new(cx, server);
                    let entity = cx.entity();
                    let dirty = ui.dirty.clone();
                    start_poller_via_context(cx, entity, port, dirty);
                    ui
                })
            },
        )
        .detach();
        cx.activate(true);
    });
}

/// AppKit zooms a new window in from a thumbnail, and when the app opens in
/// the background that animation can stall half-way, leaving a skewed sliver
/// on screen. The window is created hidden, loses the animation, then shows.
#[cfg(target_os = "macos")]
fn show_without_animation(window: &Window) {
    use objc2_app_kit::{NSView, NSWindowAnimationBehavior};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let Ok(handle) = HasWindowHandle::window_handle(window) else { return };
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else { return };
    // Safety: GPUI hands out its own live NSView for this window.
    let view: &NSView = unsafe { handle.ns_view.cast().as_ref() };
    if let Some(ns_window) = view.window() {
        ns_window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        ns_window.makeKeyAndOrderFront(None);
    }
}

/// Bridge so the poller is spawned on the entity's own context (main thread).
fn start_poller_via_context(
    cx: &mut Context<AppUi>,
    entity: Entity<AppUi>,
    port: u16,
    dirty: Arc<AtomicBool>,
) {
    cx.spawn(async move |this: gpui::WeakEntity<AppUi>, cx: &mut AsyncApp| {
        let _ = this;
        poll_loop(entity, port, dirty, cx).await;
    })
    .detach();
}

async fn poll_loop(
    entity: Entity<AppUi>,
    port: u16,
    dirty: Arc<AtomicBool>,
    cx: &mut AsyncApp,
) {
    loop {
        let selected = entity.update(cx, |ui, _| ui.selected.clone());
        let path = match &selected {
            Some(id) => format!("/api/state?run={}", url_encode(id)),
            None => "/api/state".to_string(),
        };
        let fetched = cx
            .background_spawn(async move { http(port, "GET", &path, None) })
            .await;
        let st = match fetched {
            Ok(body) => serde_json::from_str::<Value>(&body)
                .map(|v| parse_state(&v))
                .unwrap_or(State {
                    offline: true,
                    ..State::default()
                }),
            Err(_) => State {
                offline: true,
                ..State::default()
            },
        };
        entity.update(cx, |ui, cx| {
            ui.state = st;
            cx.notify();
        });

        // Refresh sooner when a POST just landed, otherwise once a second.
        for _ in 0..20 {
            if dirty.swap(false, Ordering::Relaxed) {
                break;
            }
            cx.background_executor()
                .timer(Duration::from_millis(50))
                .await;
        }
    }
}
