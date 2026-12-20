// Native window for `crew ui`: runs `node src/cli.ts serve --port 0`, reads the
// port from its first JSON line, and draws the group chat, board and diff with GPUI.

mod app;
mod chat;
mod panel;
mod server;
mod state;
mod theme;

use app::{repo_name, AppUi};
use gpui::prelude::*;
use gpui::{px, size, App, AsyncApp, Bounds, SharedString, TitlebarOptions, WeakEntity, Window, WindowBounds, WindowOptions};
use serde_json::Value;
use server::{http, spawn_server, url_encode};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Where the last folder is kept, so a Dock launch reopens it.
fn folder_file() -> Option<std::path::PathBuf> {
    let home = std::env::var("HOME").ok()?;
    let base = if cfg!(target_os = "macos") { format!("{home}/Library/Application Support") } else { format!("{home}/.config") };
    Some(std::path::PathBuf::from(base).join("crew/last-folder"))
}

fn last_folder() -> Option<String> {
    let folder = std::fs::read_to_string(folder_file()?).ok()?.trim().to_string();
    std::path::Path::new(&folder).is_dir().then_some(folder)
}

fn remember_folder(repo: &str) {
    if let Some(file) = folder_file() {
        let _ = file.parent().map(std::fs::create_dir_all);
        let _ = std::fs::write(file, repo);
    }
}

/// macOS: the system folder picker. None when cancelled, or on other systems.
fn ask_folder() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("osascript")
        .args(["-e", "POSIX path of (choose folder with prompt \"Which folder should the crew work in?\")"])
        .output()
        .ok()?;
    let folder = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !folder.is_empty()).then_some(folder)
}

/// A Dock launch has no terminal to print to: say what went wrong in a dialog.
fn alert(msg: &str) {
    if cfg!(target_os = "macos") {
        let text = msg.replace('\\', "\\\\").replace('"', "\\\"");
        let _ = std::process::Command::new("osascript").args(["-e", &format!("display alert \"Crew\" message \"{text}\"")]).output();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let smoke = args.iter().any(|a| a == "--smoke");
    // With no argument, CREW_REPO names the repo.
    let repo_arg = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .cloned()
        .or_else(|| std::env::var("CREW_REPO").ok());
    // Launched bare (Dock, Finder) the cwd is / or $HOME: never run agents there.
    // Take the folder used last time, or ask for one.
    let Some(repo_arg) = repo_arg.or_else(last_folder).or_else(ask_folder) else {
        if cfg!(target_os = "macos") {
            std::process::exit(0); // the folder dialog was cancelled
        }
        eprintln!("usage: crew-desktop <repo>   (or set CREW_REPO; `crew ui` passes it)");
        std::process::exit(2);
    };
    let repo = std::fs::canonicalize(&repo_arg)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(repo_arg);
    remember_folder(&repo);

    let server = match spawn_server(&repo) {
        Ok(s) => s,
        Err(msg) => {
            if smoke {
                println!("SMOKE_FAIL {}", msg);
            } else {
                eprintln!("crew desktop: {}", msg);
                alert(&msg);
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

    let repo_name = repo_name(&repo);
    let title: SharedString = format!("crew — {}", repo_name).into();

    gpui_platform::application().with_assets(theme::Icons).run(move |cx: &mut App| {
        // Active before the window exists, so AppKit never animates it in from the background.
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
        let window = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                // macOS: the sidebar runs to the top edge under the traffic lights.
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
                show_without_animation(window, cx);
                let view = cx.new(move |cx| {
                    let ui = AppUi::new(cx, server);
                    let dirty = ui.dirty.clone();
                    cx.spawn(async move |this, cx| poll_loop(this, port, dirty, cx).await).detach();
                    ui
                });
                window.focus(&view.read(cx).composer_focus.clone(), cx);
                view
            },
        );
        cx.spawn(async move |_cx| {
            let result = window.await;
            if let Err(error) = result {
                eprintln!("crew desktop: could not open window: {error:?}");
                std::process::exit(1);
            }
        })
        .detach();
        // Closing the window quits, which drops AppUi and with it the server.
        cx.set_quit_mode(gpui::QuitMode::LastWindowClosed);
    });
}

/// AppKit zooms a new window in from a thumbnail; shown before it has drawn,
/// that animation can stall half-way. So the window is created hidden, loses
/// the animation and comes forward after its first frame, or after 300 ms.
#[cfg(target_os = "macos")]
fn show_without_animation(window: &mut Window, cx: &mut App) {
    use objc2_app_kit::{NSView, NSWindowAnimationBehavior};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let Ok(handle) = HasWindowHandle::window_handle(window) else { return };
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else { return };
    // Safety: GPUI hands out its own live NSView for this window.
    let view: &NSView = unsafe { handle.ns_view.cast().as_ref() };
    if let Some(ns_window) = view.window() {
        ns_window.setAnimationBehavior(NSWindowAnimationBehavior::None);
    }
    window.on_next_frame(|window, cx| bring_forward(window, cx));
    window
        .spawn(cx, async |cx| {
            cx.background_executor().timer(Duration::from_millis(300)).await;
            let _ = cx.update(bring_forward);
        })
        .detach();
}

/// Under Stage Manager a window of an app that is not active lands in the
/// side strip as a tilted thumbnail, so the app asks for focus as it shows.
#[cfg(target_os = "macos")]
fn bring_forward(window: &mut Window, cx: &mut App) {
    cx.activate(true);
    window.activate_window();
}

/// Fetches /api/state off the UI thread once a second, or right after a POST.
/// Holds the view weakly, so closing the window ends the loop.
async fn poll_loop(this: WeakEntity<AppUi>, port: u16, dirty: Arc<AtomicBool>, cx: &mut AsyncApp) {
    loop {
        let Ok(selected) = this.update(cx, |ui: &mut AppUi, _| ui.selected.clone()) else { return };
        let path = match &selected {
            Some(id) => format!("/api/state?run={}", url_encode(id)),
            None => "/api/state".to_string(),
        };
        let fetched = cx.background_spawn(async move { http(port, "GET", &path, None) }).await;
        let parsed = fetched.ok().and_then(|body| serde_json::from_str::<Value>(&body).ok());
        // A failed poll keeps what is on screen and only marks it offline.
        let alive = this.update(cx, |ui, cx| ui.apply(parsed.as_ref().map(state::parse_state), cx));
        if alive.is_err() {
            return;
        }

        for _ in 0..20 {
            if dirty.swap(false, Ordering::Relaxed) {
                break;
            }
            cx.background_executor().timer(Duration::from_millis(50)).await;
        }
    }
}
