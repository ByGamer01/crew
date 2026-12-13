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
use std::collections::HashMap;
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
const INPUT: gpui::Rgba = hex_rgb(0x16171b);
const SIDEBAR_BG: gpui::Rgba = hex_rgb(0x0b0b0b);
const SELECTED: gpui::Rgba = hex_rgb(0x1c1d20);
const BORDER: gpui::Rgba = rgba(0xffffff, 0.08);
const BORDER2: gpui::Rgba = rgba(0xffffff, 0.14);
const TEXT: gpui::Rgba = hex_rgb(0xf5f5f5);
const MUTED: gpui::Rgba = hex_rgb(0xa1a1a1);
const ACCENT: gpui::Rgba = hex_rgb(0x3a5cfa);
const ACCENT_SOFT: gpui::Rgba = hex_rgb(0x7b93ff);
const ERROR: gpui::Rgba = hex_rgb(0xf87171);
const WARNING: gpui::Rgba = hex_rgb(0xfbbf24);
const GOOD: gpui::Rgba = hex_rgb(0x34d399);
const FOCUS: gpui::Rgba = rgba(0x3a5cfa, 0.65);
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
#[allow(dead_code)]
struct Message {
    from: String,
    to: String,
    task_id: Option<i64>,
    body: String,
    time: String,
}

#[derive(Clone, Default)]
#[allow(dead_code)]
struct Question {
    id: i64,
    from: String,
    task_id: Option<i64>,
    body: String,
}

#[derive(Clone, Default)]
struct Turn {
    n: i64,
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
    members: Vec<(String, i64)>,
    tasks: Vec<Task>,
    messages: Vec<Message>,
    turns: Vec<Turn>,
    questions: Vec<Question>,
    spend: Spend,
    worktrees: Vec<Worktree>,
}

/// One agent CLI, as it answers about its own session.
#[derive(Clone, Default)]
struct ProviderRow {
    id: String,
    label: String,
    installed: bool,
    version: Option<String>,
    signed_in: Option<bool>,
    can_sign_in: bool,
    account: Option<String>,
    plan: Option<String>,
    note: Option<String>,
}

/// A sign-in the server is driving right now, with its output.
#[derive(Clone, Default)]
struct LoginRow {
    provider: String,
    status: String,
    output: String,
    code: Option<i64>,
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
    providers: Vec<ProviderRow>,
    login: Option<LoginRow>,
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
    st.providers = array(v, "providers")
        .iter()
        .map(|p| ProviderRow {
            id: text(p, "id"),
            label: text(p, "label"),
            installed: field(p, "installed").as_bool().unwrap_or(false),
            version: opt_text(p, "version"),
            signed_in: field(p, "signedIn").as_bool(),
            can_sign_in: field(p, "canSignIn").as_bool().unwrap_or(false),
            account: opt_text(p, "account"),
            plan: opt_text(p, "plan"),
            note: opt_text(p, "note"),
        })
        .collect();
    if let Some(login) = field(v, "login").as_object() {
        let provider = text(&Value::Object(login.clone()), "provider");
        if !provider.is_empty() {
            let login = Value::Object(login.clone());
            st.login = Some(LoginRow {
                provider,
                status: text(&login, "status"),
                output: text(&login, "output"),
                code: login.get("code").and_then(|c| c.as_i64()),
            });
        }
    }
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
            .map(|m| (text(m, "name"), integer(m, "turns")))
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
                time: text(m, "created_at").get(11..16).unwrap_or("").to_string(),
            })
            .collect();
        rd.turns = array(&run, "turns")
            .iter()
            .map(|t| Turn {
                n: integer(t, "n"),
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
        rd.questions = array(&run, "questions")
            .iter()
            .map(|q| Question {
                id: integer(q, "id"),
                from: text(q, "from_name"),
                task_id: field(q, "task_id").as_i64(),
                body: text(q, "body"),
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
        .args(["ui", "--no-open", "--port", "0", "--json"])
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

/// Where the settings sheet is: the list on its left, the pane on its right.
#[derive(PartialEq, Clone, Copy, Debug)]
enum Section {
    General,
    Providers,
    Projects,
    About,
}

impl Section {
    const ALL: [Section; 4] = [Section::General, Section::Providers, Section::Projects, Section::About];

    fn label(self) -> &'static str {
        match self {
            Section::General => "General",
            Section::Providers => "Providers",
            Section::Projects => "Projects",
            Section::About => "About",
        }
    }
}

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
    tab: Tab,
    /// The settings sheet, when it is open, and which section it shows.
    settings: Option<Section>,
    settings_focus: FocusHandle,
    goal: String,
    turns: usize,
    /// The mode a run started from the composer will begin in.
    starts_planning: bool,
    replies: HashMap<i64, String>,
    reply_focus: HashMap<i64, FocusHandle>,
    composer_focus: FocusHandle,
    /// Sidebar search: filters the run list by goal or id.
    search: String,
    search_focus: FocusHandle,
    /// The code a CLI prints while it signs in, pasted here.
    code: String,
    code_focus: FocusHandle,
    /// Sidebar: reveal every settled run instead of the six most recent.
    settled_open: bool,
    /// Timeline: show the peer-to-peer traffic instead of folding it.
    thread_open: bool,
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
            tab: Tab::Board,
            settings: None,
            settings_focus: cx.focus_handle(),
            goal: String::new(),
            turns: 1,
            starts_planning: false,
            replies: HashMap::new(),
            reply_focus: HashMap::new(),
            composer_focus: cx.focus_handle(),
            search: String::new(),
            search_focus: cx.focus_handle(),
            code: String::new(),
            code_focus: cx.focus_handle(),
            settled_open: false,
            thread_open: false,
            sized: false,
            dirty: Arc::new(AtomicBool::new(true)),
        }
    }

    /// POST a run start; the poller refreshes the board right after.
    fn post_start(&mut self, cx: &mut Context<Self>) {
        let goal = self.goal.trim().to_string();
        if goal.is_empty() || self.state.active {
            return;
        }
        self.goal.clear();
        self.state.active = true; // optimistic: the button flips immediately
        let mode = if self.starts_planning { "plan" } else { "work" };
        let body = json!({ "goal": goal, "maxTurns": ROUNDS[self.turns], "mode": mode }).to_string();
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", "/api/runs", Some(&body)) })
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


    /// Start a CLI's own sign-in. The server drives it; the poller shows the output.
    fn post_login(&mut self, provider: String, cx: &mut Context<Self>) {
        let payload = json!({ "provider": provider }).to_string();
        self.post_to("/api/login", payload, cx);
    }

    /// Hand the code the browser showed to the CLI that is waiting for it.
    fn post_code(&mut self, cx: &mut Context<Self>) {
        let Some(login) = self.state.login.clone() else { return };
        let text = self.code.trim().to_string();
        if text.is_empty() {
            return;
        }
        let payload = json!({ "provider": login.provider, "text": text }).to_string();
        self.post_to("/api/login/input", payload, cx);
        self.code.clear();
        cx.notify();
    }

    /// Sign a CLI out here; it clears that CLI's own session, nothing is stored by crew.
    fn post_logout(&mut self, provider: String, cx: &mut Context<Self>) {
        let payload = json!({ "provider": provider }).to_string();
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", "/api/logout", Some(&payload)) })
                .await;
            dirty.store(true, Ordering::Relaxed);
        })
        .detach();
    }

    fn post_to(&mut self, path: &'static str, payload: String, cx: &mut Context<Self>) {
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", path, Some(&payload)) })
                .await;
            dirty.store(true, Ordering::Relaxed);
        })
        .detach();
        cx.notify();
    }

    /// POST an answer to a member's question.
    fn post_answer(&mut self, to: String, qid: i64, cx: &mut Context<Self>) {
        let Some(draft) = self.replies.get(&qid) else {
            return;
        };
        let body_text = draft.trim().to_string();
        if body_text.is_empty() {
            return;
        }
        self.replies.remove(&qid);
        let payload = json!({ "to": to, "body": body_text }).to_string();
        let port = self.port;
        let dirty = self.dirty.clone();
        cx.spawn(async move |_: gpui::WeakEntity<Self>, cx: &mut AsyncApp| {
            let _ = cx
                .background_spawn(async move { http(port, "POST", "/api/say", Some(&payload)) })
                .await;
            dirty.store(true, Ordering::Relaxed);
        })
        .detach();
        cx.notify();
    }

    /// The sidebar search: same text editing as the composer, no submit.
    fn handle_search(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        let ks = ev.keystroke.clone();
        if ks.modifiers.control || ks.modifiers.platform {
            if ks.key == "v" {
                if let Some(pasted) = cx.read_from_clipboard().and_then(|i| i.text()) {
                    self.search.push_str(&pasted);
                    cx.notify();
                }
            }
            return;
        }
        if ks.modifiers.alt {
            return;
        }
        if ks.key == "escape" {
            self.search.clear();
            cx.notify();
            return;
        }
        if ks.key == "backspace" {
            self.search.pop();
            cx.notify();
            return;
        }
        if ks.key == "enter" {
            return;
        }
        let ch = ks.key_char.clone().or_else(|| {
            ks.key
                .chars()
                .next()
                .filter(|_| ks.key.chars().count() == 1)
                .map(|c| c.to_string())
        });
        if let Some(ch) = ch {
            self.search.push_str(&ch);
            cx.notify();
        }
    }

    fn handle_code(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        let ks = ev.keystroke.clone();
        if ks.key == "enter" {
            self.post_code(cx);
            return;
        }
        if ks.modifiers.platform && ks.key == "v" {
            if let Some(pasted) = cx.read_from_clipboard().and_then(|i| i.text()) {
                self.code.push_str(pasted.trim());
                cx.notify();
            }
            return;
        }
        if ks.key == "backspace" {
            self.code.pop();
            cx.notify();
            return;
        }
        if let Some(ch) = ks.key_char.clone() {
            self.code.push_str(&ch);
            cx.notify();
        }
    }

    fn handle_typing(&mut self, ev: &KeyDownEvent, field: Option<i64>, cx: &mut Context<Self>) {
        let ks = ev.keystroke.clone();
        if ks.key == "enter" {
            match field {
                Some(qid) => {
                    let to = self
                        .state
                        .run
                        .as_ref()
                        .and_then(|r| r.questions.iter().find(|q| q.id == qid))
                        .map(|q| q.from.clone());
                    if let Some(to) = to {
                        self.post_answer(to, qid, cx);
                    }
                }
                None => self.post_start(cx),
            }
            return;
        }
        if ks.modifiers.control || ks.modifiers.platform {
            // paste
            if ks.key == "v" {
                if let Some(pasted) = cx.read_from_clipboard().and_then(|i| i.text()) {
                    match field {
                        Some(qid) => self.replies.entry(qid).or_default().push_str(&pasted),
                        None => self.goal.push_str(&pasted),
                    }
                    cx.notify();
                }
            }
            return;
        }
        if ks.modifiers.alt {
            return;
        }
        if ks.key == "backspace" {
            match field {
                Some(qid) => {
                    self.replies.entry(qid).or_default().pop();
                }
                None => {
                    self.goal.pop();
                }
            }
            cx.notify();
            return;
        }
        let ch = ks
            .key_char
            .clone()
            .or_else(|| {
                ks.key
                    .chars()
                    .next()
                    .filter(|_| ks.key.chars().count() == 1)
                    .map(|c| c.to_string())
            });
        if let Some(ch) = ch {
            match field {
                Some(qid) => self.replies.entry(qid).or_default().push_str(&ch),
                None => self.goal.push_str(&ch),
            }
            cx.notify();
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
        let has_run = st.run.is_some();
        let goal = st
            .run
            .as_ref()
            .map(|r| r.goal.clone())
            .unwrap_or_else(|| "new thread".into());
        let round = st
            .run
            .as_ref()
            .map(|r| r.turns.iter().map(|t| t.n).max().unwrap_or(0))
            .unwrap_or(0);
        let money = st.run.as_ref().and_then(|r| match (r.spend.calls, r.spend.cost_usd) {
            (0, _) => None,
            (_, Some(cost)) => Some(format!("${:.2}", cost)),
            (calls, None) => Some(format!("{} call(s)", calls)),
        });
        let (label, color) = if st.offline {
            ("offline".to_string(), ERROR)
        } else if st.active {
            ("running".to_string(), WARNING)
        } else {
            match st.run.as_ref().map(|r| r.status.clone()) {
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
                        .when_some(run_ended_time(st.run.as_ref()), |el, ended| {
                            el.child(format!("· {ended}"))
                        }),
                )
            })
            .when_some(st.run.clone(), |el, run| {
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
            .child(div().text_size(px(13.)).text_color(MUTED).child("▤"))
            .child(div().text_size(px(13.)).text_color(MUTED).child("⧉"))
            .child(div().text_size(px(13.)).text_color(MUTED).child("◫"))
    }

    /// T3's sidebar: title bar over the traffic lights, search, recent runs,
    /// a "Settled N" row at the foot and the icon row.
    fn sidebar(&self, cx: &Context<Self>, _window: &Window) -> impl IntoElement {
        let st = &self.state;
        let needs_signin = st
            .providers
            .iter()
            .any(|p| p.installed && p.can_sign_in && p.signed_in != Some(true));
        let current = st.run.as_ref().map(|r| r.id.clone()).or(self.selected.clone());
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
            all.iter().take(6).cloned().collect()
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
                    .child(div().text_size(px(13.5)).text_color(TEXT).child(run.goal.clone()))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_size(px(11.)).text_color(MUTED).child("▭ this Mac"))
                            .child(div().flex_1())
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(if run.status == "running" { ACCENT_SOFT } else { MUTED })
                                    .child("✳"),
                            ),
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
                    .child(div().text_size(px(13.)).text_color(MUTED).child("▤"))
                    .child(div().text_size(px(13.5)).text_color(TEXT).child("crew"))
                    .child(div().flex_1())
                    .child(div().text_size(px(13.)).text_color(MUTED).child("←"))
                    .child(div().text_size(px(13.)).text_color(MUTED).child("→"));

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
                            .child(div().text_size(px(12.5)).text_color(MUTED).child("⧉"))
                            .child(div().text_size(px(12.5)).text_color(MUTED).child("✎")),
                    ),
            )
            .child(div().id("run-list").flex_1().min_h_0().overflow_y_scroll().children(rows))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .px_3()
                    .py_2()
                    .flex_shrink_0()
                    .border_t_1()
                    .border_color(BORDER)
                    .child(
                        div()
                            .id("open-settings")
                            .on_click(cx.listener(|ui, _: &ClickEvent, window, cx| {
                                ui.settings = Some(Section::General);
                                window.focus(&ui.settings_focus.clone(), cx);
                                cx.notify();
                            }))
                            .flex()
                            .items_center()
                            .gap_1()
                            .px_1()
                            .rounded_md()
                            .text_size(px(13.))
                            .text_color(if needs_signin { WARNING } else { MUTED })
                            .hover(|el| el.bg(RAISED).text_color(TEXT))
                            .child("⚙")
                            .when(needs_signin, |el| {
                                el.child(div().size(px(4.)).rounded_full().bg(WARNING))
                            }),
                    )
                    .child(div().text_size(px(13.)).text_color(MUTED).child("⌘"))
                    .child(div().text_size(px(13.)).text_color(MUTED).child("◷"))
                    .child(div().text_size(px(13.)).text_color(MUTED).child("▤"))
                    .child(div().flex_1())
                    .child(div().text_size(px(13.)).text_color(MUTED).child("⤓")),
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
        for (title, tasks) in sections {
            let mut cards: Vec<gpui::AnyElement> = Vec::new();
            if tasks.is_empty() {
                cards.push(
                    div()
                        .py_2()
                        .text_size(px(12.))
                        .text_color(MUTED)
                        .child(empty_line(title))
                        .into_any_element(),
                );
            }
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


    /// "Your AIs": each CLI's own answer about its session, and the sign-in it
    /// drives. crew never holds a credential; it asks and forwards.
    fn ais(&self, cx: &Context<Self>, window: &Window) -> impl IntoElement {
        let st = &self.state;
        let mut cards: Vec<gpui::AnyElement> = Vec::new();

        for provider in &st.providers {
            let id = provider.id.clone();
            let signed = provider.signed_in == Some(true);
            let meta = match (&provider.account, &provider.plan) {
                (Some(account), Some(plan)) => format!("{account} · {plan}"),
                (Some(account), None) => account.clone(),
                (None, Some(plan)) => plan.clone(),
                (None, None) => provider
                    .version
                    .clone()
                    .or_else(|| provider.note.clone())
                    .unwrap_or_else(|| "—".into()),
            };
            let button = if !provider.installed {
                div()
                    .text_size(px(11.))
                    .text_color(MUTED)
                    .child(provider.note.clone().unwrap_or_else(|| "not installed".into()))
                    .into_any_element()
            } else if !provider.can_sign_in {
                div()
                    .text_size(px(11.))
                    .text_color(MUTED)
                    .child(provider.note.clone().unwrap_or_else(|| "no account".into()))
                    .into_any_element()
            } else if signed {
                let id = id.clone();
                div()
                    .id(SharedString::from(format!("out-{}", provider.id)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.post_logout(id.clone(), cx);
                    }))
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .text_size(px(11.))
                    .text_color(MUTED)
                    .hover(|el| el.bg(RAISED).text_color(TEXT))
                    .child("Sign out")
                    .into_any_element()
            } else {
                let id = id.clone();
                div()
                    .id(SharedString::from(format!("in-{}", provider.id)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.code.clear();
                        ui.post_login(id.clone(), cx);
                    }))
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .bg(ACCENT)
                    .text_size(px(11.))
                    .text_color(WHITE)
                    .hover(|el| el.opacity(0.9))
                    .child("Sign in")
                    .into_any_element()
            };

            cards.push(
                div()
                    .id(SharedString::from(format!("provider-{}", provider.id)))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_3()
                    .mb_2()
                    .bg(SURFACE)
                    .border_1()
                    .border_color(BORDER)
                    .rounded_xl()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .size(px(6.))
                                    .rounded_full()
                                    .bg(if !provider.installed {
                                        rgba(0xffffff, 0.18)
                                    } else if signed {
                                        GOOD
                                    } else {
                                        WARNING
                                    }),
                            )
                            .child(div().text_size(px(13.)).text_color(TEXT).child(provider.label.clone()))
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(rgba(0xffffff, 0.3))
                                    .child(provider.id.clone()),
                            )
                            .child(div().flex_1())
                            .child(button),
                    )
                    .child(div().text_size(px(11.)).text_color(MUTED).child(meta))
                    .into_any_element(),
            );
        }

        if cards.is_empty() {
            cards.push(
                div()
                    .p_3()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("no CLI answered yet")
                    .into_any_element(),
            );
        }

        // The sign-in in flight: the CLI's own words, and a place for the code.
        if let Some(login) = &st.login {
            let running = login.status == "running";
            let focused = self.code_focus.is_focused(window);
            let focus = self.code_focus.clone();
            let code = self.code.clone();
            let shown = if code.is_empty() && !focused {
                "paste the code the browser showed".to_string()
            } else {
                code
            };
            let color = if shown.starts_with("paste") && !focused { MUTED } else { TEXT };
            cards.push(
                div()
                    .id("signin")
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_3()
                    .bg(SURFACE)
                    .border_1()
                    .border_color(if running { BORDER2 } else { BORDER })
                    .rounded_xl()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_size(px(11.5)).text_color(TEXT).child(format!("Signing in · {}", login.provider)))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(match login.status.as_str() {
                                        "done" => GOOD,
                                        "failed" => ERROR,
                                        _ => WARNING,
                                    })
                                    .child(login.status.clone()),
                            )
                            .child(div().flex_1())
                            .when_some(login.code, |el, code| {
                                el.child(div().text_size(px(11.)).text_color(MUTED).child(format!("exit {code}")))
                            }),
                    )
                    .child(
                        div()
                            .id("signin-out")
                            .max_h(px(170.))
                            .min_h_0()
                            .overflow_y_scroll()
                            .p_2()
                            .bg(INPUT)
                            .rounded_md()
                            .font_family("monospace")
                            .text_size(px(10.5))
                            .text_color(if login.output.is_empty() { MUTED } else { TEXT })
                            .child(if login.output.is_empty() {
                                "waiting for the CLI…".to_string()
                            } else {
                                login.output.clone()
                            }),
                    )
                    .when(running, |el| {
                        el.child(
                            div()
                                .id("code")
                                .flex()
                                .items_center()
                                .gap_2()
                                .px_2()
                                .py_1()
                                .bg(INPUT)
                                .border_1()
                                .border_color(if focused { FOCUS } else { BORDER2 })
                                .rounded_md()
                                .track_focus(&focus)
                                .on_mouse_down(
                                    gpui::MouseButton::Left,
                                    cx.listener(move |_, _: &gpui::MouseDownEvent, window, cx| {
                                        window.focus(&focus, cx);
                                    }),
                                )
                                .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                                    ui.handle_code(ev, cx);
                                }))
                                .cursor(gpui::CursorStyle::IBeam)
                                .child(
                                    div()
                                        .flex_1()
                                        .text_size(px(12.))
                                        .text_color(color)
                                        .child(shown),
                                )
                                .child(caret(focused, "caret-code")),
                        )
                    })
                    .into_any_element(),
            );
        }

        div().flex().flex_col().children(cards)
    }


    /// T3's settings: a sheet over the window, a list on the left, one section
    /// on the right. The sign-in lives here, under Providers, not in a tab.
    fn settings_sheet(&mut self, cx: &mut Context<Self>, window: &Window) -> impl IntoElement {
        let section = self.settings.unwrap_or(Section::General);
        let focus = self.settings_focus.clone();

        let nav: Vec<gpui::AnyElement> = Section::ALL
            .iter()
            .map(|entry| {
                let this = *entry;
                let on = this == section;
                div()
                    .id(SharedString::from(format!("section-{:?}", this)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.settings = Some(this);
                        cx.notify();
                    }))
                    .mx_1()
                    .px_2()
                    .py_2()
                    .rounded_md()
                    .text_size(px(12.5))
                    .text_color(if on { TEXT } else { MUTED })
                    .when(on, |el| el.bg(SELECTED))
                    .hover(|el| el.bg(RAISED))
                    .child(this.label())
                    .into_any_element()
            })
            .collect();

        let body = match section {
            Section::General => self.settings_general(cx).into_any_element(),
            Section::Providers => self.ais(cx, window).into_any_element(),
            Section::Projects => self.settings_projects().into_any_element(),
            Section::About => settings_about().into_any_element(),
        };

        div()
            .id("settings-backdrop")
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgba(0x000000, 0.55))
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(|ui, _: &gpui::MouseDownEvent, _, cx| {
                    ui.settings = None;
                    cx.notify();
                }),
            )
            .child(
                div()
                    .id("settings")
                    .w(px(880.))
                    .h(px(640.))
                    .flex()
                    .flex_row()
                    .bg(CANVAS)
                    .border_1()
                    .border_color(BORDER2)
                    .rounded_xl()
                    .overflow_hidden()
                    .track_focus(&focus)
                    .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                        if ev.keystroke.key == "escape" {
                            ui.settings = None;
                            cx.notify();
                        }
                    }))
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        |_: &gpui::MouseDownEvent, _, cx| cx.stop_propagation(),
                    )
                    // the list on the left, under the wordmark
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(216.))
                            .flex_shrink_0()
                            .py_3()
                            .bg(SIDEBAR_BG)
                            .border_r_1()
                            .border_color(BORDER)
                            .child(
                                div()
                                    .px_3()
                                    .pb_3()
                                    .text_size(px(13.))
                                    .text_color(TEXT)
                                    .child("Settings"),
                            )
                            .children(nav),
                    )
                    // one section on the right
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w_0()
                            .min_h_0()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .h(px(52.))
                                    .px_5()
                                    .flex_shrink_0()
                                    .border_b_1()
                                    .border_color(BORDER)
                                    .child(div().text_size(px(12.5)).text_color(MUTED).child("Settings"))
                                    .child(div().text_size(px(12.5)).text_color(rgba(0xffffff, 0.25)).child("/"))
                                    .child(div().text_size(px(13.)).text_color(TEXT).child(section.label()))
                                    .child(div().flex_1())
                                    .child(
                                        div()
                                            .id("close-settings")
                                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                                ui.settings = None;
                                                cx.notify();
                                            }))
                                            .px_2()
                                            .py_1()
                                            .rounded_md()
                                            .text_size(px(13.))
                                            .text_color(MUTED)
                                            .hover(|el| el.bg(RAISED).text_color(TEXT))
                                            .child("✕"),
                                    ),
                            )
                            .child(
                                div()
                                    .id("settings-body")
                                    .flex_1()
                                    .min_h_0()
                                    .overflow_y_scroll()
                                    .px_5()
                                    .py_4()
                                    .child(body),
                            ),
                    ),
            )
    }

    fn settings_general(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let folded = !self.settled_open;
        let quiet = !self.thread_open;
        let toggle = |id: &'static str, on: bool| {
            div()
                .id(id)
                .w(px(34.))
                .h(px(20.))
                .p(px(2.))
                .rounded_full()
                .bg(if on { ACCENT } else { rgba(0xffffff, 0.16) })
                .flex()
                .items_center()
                .when(on, |el| el.justify_end())
                .child(div().size(px(16.)).rounded_full().bg(WHITE))
        };

        div()
            .flex()
            .flex_col()
            .gap_4()
            .child(settings_heading("Sidebar"))
            .child(settings_row(
                "Fold settled runs",
                "Keep the six most recent in the list and put the rest behind Settled, as T3 does.",
                div()
                    .id("set-fold")
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.settled_open = !ui.settled_open;
                        cx.notify();
                    }))
                    .child(toggle("fold", folded)),
            ))
            .child(settings_heading("Conversation"))
            .child(settings_row(
                "Quiet crew traffic",
                "Peer-to-peer messages fold into the Thinking line. Off shows every message inline.",
                div()
                    .id("set-quiet")
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.thread_open = !ui.thread_open;
                        cx.notify();
                    }))
                    .child(toggle("quiet", quiet)),
            ))
            .child(
                div()
                    .id("restore")
                    .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                        ui.settled_open = false;
                        ui.thread_open = false;
                        cx.notify();
                    }))
                    .self_start()
                    .px_3()
                    .py_1()
                    .rounded_md()
                    .border_1()
                    .border_color(BORDER2)
                    .text_size(px(11.5))
                    .text_color(MUTED)
                    .hover(|el| el.bg(RAISED).text_color(TEXT))
                    .child("Restore defaults"),
            )
    }

    fn settings_projects(&self) -> impl IntoElement {
        let st = &self.state;
        let mut rows: Vec<gpui::AnyElement> = vec![
            settings_heading("Project").into_any_element(),
            div()
                .font_family("monospace")
                .text_size(px(12.))
                .text_color(MUTED)
                .child(st.repo.clone())
                .into_any_element(),
            settings_heading("Members").into_any_element(),
        ];
        if st.members_cfg.is_empty() {
            rows.push(
                div()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("no crew.json here yet: crew init writes one from the CLIs installed")
                    .into_any_element(),
            );
        }
        for member in &st.members_cfg {
            rows.push(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .py_1()
                    .child(div().text_size(px(12.5)).text_color(TEXT).child(member.name.clone()))
                    .child(div().text_size(px(11.5)).text_color(MUTED).child(member.provider.clone()))
                    .into_any_element(),
            );
        }
        rows.push(
            div()
                .mt_2()
                .text_size(px(11.))
                .text_color(rgba(0xffffff, 0.35))
                .child("crew.json in the project root is the source of truth; the app only reads it.")
                .into_any_element(),
        );
        div().flex().flex_col().children(rows)
    }

    /// T3's second pane: the questions that need a human, then the surface tabs.
    fn right_panel(&mut self, cx: &mut Context<Self>, window: &Window) -> impl IntoElement {
        let st = self.state.clone();
        let run = st.run.clone().unwrap_or_default();

        let mut children: Vec<gpui::AnyElement> = Vec::new();

        // "Needs you" — questions from the crew; the pane keeps room for the tabs.
        let waiting = run.questions.len();
        for q in run.questions.iter().take(2) {
            let qid = q.id;
            let from = q.from.clone();
            let focus = self
                .reply_focus
                .entry(q.id)
                .or_insert_with(|| cx.focus_handle())
                .clone();
            let reply_focused = focus.is_focused(window);
            let draft = self.replies.entry(q.id).or_default().clone();
            let empty = draft.trim().is_empty();
            children.push(
                div()
                    .id(SharedString::from(format!("need-{}", q.id)))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .mt_2()
                    .ml_3()
                    .mr_1()
                    .p_3()
                    .bg(SURFACE)
                    .border_1()
                    .border_color(BORDER)
                    .rounded_xl()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(div().size(px(5.)).rounded_full().bg(WARNING))
                            .child(div().text_size(px(11.)).text_color(MUTED).child("Needs you")),
                    )
                    .child(div().text_size(px(12.5)).child(q.body.clone()))
                    .child(
                        div()
                            .id(SharedString::from(format!("reply-{}", q.id)))
                            .flex()
                            .items_center()
                            .mt_1()
                            .track_focus(&focus)
                            .on_mouse_down(
                                gpui::MouseButton::Left,
                                cx.listener(move |_, _: &gpui::MouseDownEvent, window, cx| {
                                    window.focus(&focus, cx);
                                }),
                            )
                            .on_key_down(cx.listener(move |ui, ev: &KeyDownEvent, _, cx| {
                                ui.handle_typing(ev, Some(qid), cx);
                            }))
                            .flex_1()
                            .px_2()
                            .py_1()
                            .bg(INPUT)
                            .border_1()
                            .border_color(if reply_focused { FOCUS } else { BORDER2 })
                            .rounded_md()
                            .cursor(gpui::CursorStyle::IBeam)
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .min_w_0()
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .text_color(if draft.is_empty() && !reply_focused {
                                                MUTED
                                            } else {
                                                TEXT
                                            })
                                            .child(if draft.is_empty() && !reply_focused {
                                                format!("answer {}…", from)
                                            } else {
                                                draft
                                            }),
                                    )
                                    .child(caret(reply_focused, q.id as u64)),
                            ),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("send-{}", q.id)))
                            .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                                ui.post_answer(from.clone(), qid, cx);
                            }))
                            .mt_1()
                            .px_3()
                            .py_1()
                            .self_start()
                            .text_size(px(12.))
                            .bg(if empty { RAISED } else { ACCENT })
                            .text_color(WHITE)
                            .rounded_md()
                            .when(empty, |el| el.text_color(MUTED))
                            .child("Send"),
                    )
                    .into_any_element(),
            );
        }

        if waiting > 2 {
            children.push(
                div()
                    .px_3()
                    .pt_2()
                    .text_size(px(11.5))
                    .text_color(MUTED)
                    .child(format!("+{} more waiting", waiting - 2))
                    .into_any_element(),
            );
        }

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
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .h(px(44.))
                    .px_3()
                    .flex_shrink_0()
                    .child(div().text_size(px(14.)).text_color(MUTED).child("+"))
                    .child(div().flex_1())
                    .child(div().text_size(px(13.)).text_color(MUTED).child("▤"))
                    .child(div().text_size(px(13.)).text_color(MUTED).child("⧉")),
            )
            .children(children)
            .child(tab_row)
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

    /// T3's timeline: the human's turns as bubbles, what the crew says to the
    /// human as plain answers, and peer-to-peer traffic folded into "Thinking".
    fn mailbox(&mut self, cx: &Context<Self>, run: &RunDetail) -> impl IntoElement {
        let mut items: Vec<gpui::AnyElement> = Vec::new();
        let thoughts: Vec<&Message> = run
            .messages
            .iter()
            .filter(|m| m.from != "you" && m.to != "human")
            .collect();

        // The crew's own traffic stays out of the way: one line, open on click.
        if !thoughts.is_empty() {
            let mut rows: Vec<gpui::AnyElement> = Vec::new();
            for m in &thoughts {
                rows.push(
                    div()
                        .flex()
                        .items_start()
                        .gap_3()
                        .py_1()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(12.))
                                .text_color(MUTED)
                                .child(m.body.clone()),
                        )
                        .child(
                            div()
                                .text_size(px(10.5))
                                .text_color(rgba(0xffffff, 0.30))
                                .child(m.time.clone()),
                        )
                        .into_any_element(),
                );
            }
            items.push(
                div()
                    .flex()
                    .flex_col()
                    .mb_2()
                    .child(
                        div()
                            .id("thoughts-toggle")
                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                ui.thread_open = !ui.thread_open;
                                cx.notify();
                            }))
                            .flex()
                            .items_center()
                            .gap_2()
                            .py_1()
                            .rounded_md()
                            .hover(|el| el.bg(RAISED))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgba(0xffffff, 0.45))
                                    .child(if self.thread_open { "⌄" } else { "›" }),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(MUTED)
                                    .child(format!("Thinking · {} messages", thoughts.len())),
                            ),
                    )
                    .when(self.thread_open, |el| {
                        el.child(div().flex().flex_col().pl_4().children(rows))
                    })
                    .into_any_element(),
            );
        }

        // What the crew tells the human is the conversation: bubbles for you,
        // plain answers for them, in the order they happened.
        for m in run.messages.iter().rev() {
            if m.from == "you" {
                items.push(
                    div()
                        .flex()
                        .justify_end()
                        .py_1()
                        .child(
                            div()
                                .max_w(px(520.))
                                .px_3()
                                .py_2()
                                .bg(hex_rgb(0x26272b))
                                .rounded_xl()
                                .child(div().text_size(px(13.)).text_color(TEXT).child(m.body.clone())),
                        )
                        .into_any_element(),
                );
            } else if m.to == "human" {
                items.push(
                    div()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .py_2()
                        .child(div().text_size(px(13.5)).text_color(TEXT).child(m.body.clone()))
                        .child(
                            div()
                                .text_size(px(10.5))
                                .text_color(rgba(0xffffff, 0.35))
                                .child(m.time.clone()),
                        )
                        .into_any_element(),
                );
            }
        }

        if items.is_empty() {
            items.push(
                div()
                    .py_2()
                    .text_size(px(12.))
                    .text_color(MUTED)
                    .child("nothing yet")
                    .into_any_element(),
            );
        }

        div()
            .flex()
            .flex_col()
            .children(items)
            .with_animation(
                SharedString::from(format!("thread-{}", run.messages.len())),
                Animation::new(Duration::from_millis(200)).with_easing(ease_out),
                |el, delta| el.opacity(0.35 + 0.65 * delta),
            )
    }

    fn composer(&mut self, cx: &mut Context<Self>, window: &Window) -> impl IntoElement {
        let st = &self.state;
        let busy = st.active;
        let no_members = st.members_cfg.is_empty();
        let goal = self.goal.clone();
        let focus = self.composer_focus.clone();
        let turns = self.turns;
        let focused = self.composer_focus.is_focused(window);

        let placeholder = if no_members {
            "add members to crew.json first (crew init)".to_string()
        } else {
            "Ask anything — what should the crew do?".to_string()
        };
        let (shown, shown_color) = if goal.is_empty() {
            (placeholder, MUTED)
        } else {
            (goal, TEXT)
        };

        let input = div()
            .id("composer-input")
            .flex_1()
            .flex()
            .items_center()
            .track_focus(&focus)
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(move |_, _: &gpui::MouseDownEvent, window, cx| {
                    window.focus(&focus, cx);
                }),
            )
            .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                ui.handle_typing(ev, None, cx);
            }))
            .min_h(px(24.))
            .cursor(gpui::CursorStyle::IBeam)
            .child(
                div()
                    .flex()
                    .items_center()
                    .min_w_0()
                    .child(div().text_size(px(13.5)).text_color(shown_color).child(shown))
                    .child(caret(focused, "caret-composer")),
            );

        let rounds_label = format!("{} rounds", ROUNDS[turns]);

        div()
            .id("composer")
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .pt_2()
            .pb_2()
            .bg(SURFACE)
            .border_1()
            .border_color(if focused { BORDER2 } else { BORDER })
            .rounded_xl()
            .child(input)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(div().text_size(px(14.)).text_color(MUTED).child("⊕"))
                    // First phase of the run: plan (propose and debate) or work (claim and execute).
                    .child(
                        div()
                            .id("start-mode")
                            .flex()
                            .gap_1()
                            .child(
                                div()
                                    .id("mode-seg-plan")
                                    .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                        ui.starts_planning = true;
                                        cx.notify();
                                    }))
                                    .px_1()
                                    .py_1()
                                    .rounded_sm()
                                    .text_size(px(11.5))
                                    .text_color(if self.starts_planning { TEXT } else { MUTED })
                                    .hover(|el| el.text_color(TEXT))
                                    .child("Plan"),
                            )
                            .child(
                                div()
                                    .id("mode-seg-work")
                                    .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                        ui.starts_planning = false;
                                        cx.notify();
                                    }))
                                    .px_1()
                                    .py_1()
                                    .rounded_sm()
                                    .text_size(px(11.5))
                                    .text_color(if self.starts_planning { MUTED } else { TEXT })
                                    .hover(|el| el.text_color(TEXT))
                                    .child("Work"),
                            ),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .id("rounds")
                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                ui.turns = (ui.turns + 1) % ROUNDS.len();
                                cx.notify();
                            }))
                            .px_2()
                            .py_1()
                            .text_size(px(11.5))
                            .text_color(MUTED)
                            .rounded_md()
                            .hover(|el| el.bg(RAISED))
                            .child(format!("✳ {rounds_label}")),
                    )
                    .child(div().text_size(px(14.)).text_color(MUTED).child("◍"))
                    .child(
                        div()
                            .id("start")
                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                ui.post_start(cx);
                            }))
                            .size_8()
                            .rounded_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(if busy { ERROR } else { ACCENT })
                            .text_color(WHITE)
                            .text_size(px(13.))
                            .with_animation(
                                "send-button",
                                Animation::new(Duration::from_millis(900))
                                    .repeat()
                                    .with_easing(ease_in_out),
                                move |el, delta| {
                                    el.opacity(if busy { 0.6 + 0.4 * delta } else { 1.0 })
                                },
                            )
                            .child(if busy { "■".to_string() } else { "↑".to_string() }),
                    ),
            )
            .child(
                div()
                    .h(px(1.))
                    .mt_1()
                    .rounded_full()
                    .bg(ACCENT)
                    .with_animation(
                        SharedString::from(if focused { "glow-on" } else { "glow-off" }),
                        Animation::new(Duration::from_millis(180)),
                        move |el, delta| {
                            el.opacity(if focused { 0.75 * delta } else { 0.75 * (1. - delta) })
                        },
                    ),
            )
    }
}


fn settings_heading(title: &str) -> impl IntoElement {
    div().text_size(px(12.)).text_color(TEXT).child(title.to_string())
}

fn settings_row(title: &str, detail: &str, control: impl IntoElement) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap_4()
        .px_3()
        .py_3()
        .bg(SURFACE)
        .border_1()
        .border_color(BORDER)
        .rounded_xl()
        .child(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .flex_1()
                .min_w_0()
                .child(div().text_size(px(12.5)).text_color(TEXT).child(title.to_string()))
                .child(div().text_size(px(11.)).text_color(MUTED).child(detail.to_string())),
        )
        .child(control)
}

fn settings_about() -> impl IntoElement {
    let version = env!("CARGO_PKG_VERSION");
    div()
        .flex()
        .flex_col()
        .gap_4()
        .child(settings_heading("crew"))
        .child(
            div()
                .text_size(px(12.)
                )
                .text_color(MUTED)
                .child(format!("version {version} · MIT")),
        )
        .child(settings_row(
            "No credentials",
            "Each CLI keeps its own session; crew asks it who it is and forwards the code you paste. Nothing is stored here.",
            div().text_size(px(11.)).text_color(rgba(0xffffff, 0.35)).child("by design"),
        ))
        .child(
            div()
                .text_size(px(11.5))
                .text_color(MUTED)
                .child("github.com/ByGamer01/crew"),
        )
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
        let right = self.right_panel(cx, window);
        let sheet = self.settings.map(|_| self.settings_sheet(cx, window));
        let run = self.state.run.clone();
        let has_run = run.is_some();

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
                                .child(self.mailbox(cx, run)),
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
                            .child("What should the crew build?"),
                    )
                    .child(
                        div()
                            .mt_2()
                            .text_size(px(13.))
                            .text_color(MUTED)
                            .child("or pick a run on the left"),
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
                            .child(format!("▭ {repo_name}"))
                            .child("·")
                            .child(format!("✳ {peers} peers"))
                            .child("·")
                            .child("⊘ full access"),
                    )
                    .into_any_element()
            }
        };

        div()
            .id("root")
            .relative()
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
            .when(has_run, |el| el.child(right))
            .when_some(sheet, |el, sheet| el.child(sheet))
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

fn empty_line(title: &str) -> &'static str {
    match title {
        "UNCLAIMED" => "nothing unclaimed",
        "IN PROGRESS" => "nobody working",
        _ => "nothing closed yet",
    }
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
                ..Default::default()
            },
            move |_, cx| {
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

#[cfg(test)]
mod tests {
    use super::*;

    // The window reads the same /api/state the browser does, so the sign-in
    // surface depends on this parse: a provider that cannot sign in must not
    // offer it, and a running login must carry its output through.

    const STATE: &str = r#"{
        "repo": "/tmp/demo",
        "providers": [
            { "id": "claude", "label": "Claude Code", "installed": true, "version": "2.1.332",
              "signedIn": true, "account": "someone@example.com", "plan": "max",
              "canSignIn": true, "note": "expires 2027-01-01" },
            { "id": "ollama", "label": "Ollama", "installed": true, "version": "0.40.21",
              "signedIn": null, "account": null, "plan": null,
              "canSignIn": false, "note": "local models, no account" }
        ],
        "login": { "provider": "agy", "status": "running", "output": "open this URL", "code": null },
        "runs": [], "run": null, "report": "", "active": null
    }"#;

    #[test]
    fn providers_keep_who_can_sign_in() {
        let state = parse_state(&serde_json::from_str(STATE).unwrap());
        assert_eq!(state.providers.len(), 2);
        assert_eq!(state.providers[0].id, "claude");
        assert_eq!(state.providers[0].signed_in, Some(true));
        assert!(state.providers[0].can_sign_in);
        assert_eq!(state.providers[0].account.as_deref(), Some("someone@example.com"));
        assert!(!state.providers[1].can_sign_in);
        assert_eq!(state.providers[1].signed_in, None);
    }

    #[test]
    fn a_running_login_carries_its_output() {
        let state = parse_state(&serde_json::from_str(STATE).unwrap());
        let login = state.login.expect("login");
        assert_eq!(login.provider, "agy");
        assert_eq!(login.status, "running");
        assert_eq!(login.output, "open this URL");
        assert_eq!(login.code, None);
    }
}
