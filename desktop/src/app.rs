//! The window: sidebar, conversation, composer with the crew picker, side panel and settings.

use crate::chat::{split_mention, timeline};
use crate::panel;
use crate::server::{http, Server};
use crate::state::{parse_providers, Member, Provider, RunDetail, State};
use crate::theme::*;
use gpui::prelude::*;
use gpui::{
    canvas, deferred, div, px, size, AsyncApp, Bounds, ClickEvent, Context, ElementId, ElementInputHandler, Entity,
    EntityInputHandler, FocusHandle, KeyDownEvent, MouseButton, MouseDownEvent, PathPromptOptions, Pixels, Render,
    SharedString, Stateful, UTF16Selection, WeakEntity, Window,
};
use std::ops::Range;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(PartialEq, Clone, Copy)]
enum Tab {
    Board,
    Changes,
}

/// How the next run organises itself (see Flow in src/db.ts).
#[derive(PartialEq, Clone)]
enum Flow {
    Peers,
    Lead(String),
    Relay,
}

#[derive(PartialEq, Clone, Copy)]
enum View {
    Chat,
    Settings,
}

pub struct AppUi {
    /// Owned for its Drop, which kills the server's process group.
    server: Server,
    pub state: State,
    providers: Vec<Provider>,
    pub selected: Option<String>,
    view: View,
    /// "New chat": show the empty composer even though the server has runs.
    new_thread: bool,
    sidebar_open: bool,
    panel_open: bool,
    tab: Tab,
    draft: String,
    /// The next run starts in plan mode (propose and debate) instead of work.
    plan: bool,
    /// How the next run organises itself.
    flow: Flow,
    flow_open: bool,
    picker_open: bool,
    /// The member whose effort levels are listed in the picker.
    effort_open: Option<String>,
    /// Members left out of the next run; everyone else joins.
    benched: HashSet<String>,
    /// Effort for the next run, per member, over crew.json's.
    effort: HashMap<String, String>,
    /// The sign-in code being typed in settings.
    code: String,
    /// The add-your-own form: name, run, sign in, status.
    form: [String; 4],
    form_focus: [FocusHandle; 4],
    form_error: Option<String>,
    /// A line for settings, such as where to finish a sign-in.
    notice: Option<String>,
    /// Why the server refused the last click (a new seat, a permission, a run); cleared by the next one that works.
    action_error: Option<String>,
    search: String,
    /// Text a dead key or an input method is still composing (á, ñ, かな), as a byte range of the focused field.
    marked: Option<Range<usize>>,
    pub composer_focus: FocusHandle,
    search_focus: FocusHandle,
    code_focus: FocusHandle,
    /// Sidebar: every settled run instead of the eight most recent.
    settled_open: bool,
    /// Folded "worked" rows in the chat that you unfolded, by run and position.
    work_open: HashSet<String>,
    /// macOS can restore a stale frame; the first render forces ours once.
    sized: bool,
    pub dirty: Arc<AtomicBool>,
}

impl AppUi {
    pub fn toggle_work(&mut self, key: &str) {
        if !self.work_open.remove(key) {
            self.work_open.insert(key.to_string());
        }
    }

    pub fn new(cx: &mut Context<Self>, server: Server) -> Self {
        Self {
            server,
            state: State { offline: true, ..State::default() },
            providers: Vec::new(),
            selected: None,
            view: View::Chat,
            new_thread: false,
            sidebar_open: true,
            panel_open: true,
            tab: Tab::Board,
            draft: String::new(),
            plan: false,
            flow: Flow::Peers,
            flow_open: false,
            picker_open: false,
            effort_open: None,
            benched: HashSet::new(),
            effort: HashMap::new(),
            code: String::new(),
            marked: None,
            form: Default::default(),
            form_focus: std::array::from_fn(|_| cx.focus_handle()),
            form_error: None,
            notice: None,
            action_error: None,
            search: String::new(),
            composer_focus: cx.focus_handle(),
            search_focus: cx.focus_handle(),
            code_focus: cx.focus_handle(),
            settled_open: false,
            work_open: HashSet::new(),
            sized: false,
            dirty: Arc::new(AtomicBool::new(true)),
        }
    }

    /// Takes a fresh poll. A finished sign-in changes what the CLIs report, so settings re-asks them.
    pub fn apply(&mut self, next: Option<State>, cx: &mut Context<Self>) {
        let Some(next) = next else {
            self.state.offline = true;
            cx.notify();
            return;
        };
        let was_signing_in = self.state.login.as_ref().is_some_and(|l| l.status == "running");
        let signing_in = next.login.as_ref().is_some_and(|l| l.status == "running");
        self.state = next;
        if was_signing_in && !signing_in {
            self.refresh_providers(cx);
        }
        cx.notify();
    }

    /// The run on screen, which the composer writes into: the live one, or a finished one it takes up again.
    fn shown_run(&self) -> Option<&RunDetail> {
        if self.new_thread || self.view == View::Settings {
            None
        } else {
            self.state.run.as_ref()
        }
    }

    /// The run on screen while its crew is working: the composer talks to it.
    fn live_run(&self) -> Option<&RunDetail> {
        self.shown_run().filter(|r| r.status == "running")
    }

    /// The members the next run would take.
    fn picked(&self) -> Vec<&Member> {
        self.state.members.iter().filter(|m| !self.benched.contains(&m.name)).collect()
    }

    /// The composer's one action: in a new chat a goal starts a run; in a chat
    /// on screen the text goes to everyone, or to one member with "@name ...",
    /// and a finished chat is taken up again with the same agent sessions.
    fn send(&mut self, cx: &mut Context<Self>) {
        let text = self.draft.trim().to_string();
        if text.is_empty() || self.state.stopping {
            return;
        }
        let (path, body) = if let Some(run) = self.shown_run() {
            let (to, said) = split_mention(&text, &run.members);
            if said.is_empty() || (run.status != "running" && self.state.active) {
                return;
            }
            ("/api/say", json!({ "to": to, "body": said, "run": run.id }))
        } else {
            let picked: Vec<String> = self.picked().iter().map(|m| m.name.clone()).collect();
            if self.state.active || picked.is_empty() {
                return;
            }
            self.new_thread = false;
            self.selected = None;
            let mode = if self.plan { "plan" } else { "work" };
            let (flow, lead) = match &self.flow {
                // A lead that was benched since it was chosen cannot lead.
                Flow::Lead(name) if picked.contains(name) => ("lead", Some(name.clone())),
                Flow::Relay if picked.len() > 1 => ("relay", None),
                _ => ("peers", None),
            };
            ("/api/runs", json!({ "goal": text, "mode": mode, "members": picked, "effort": self.effort, "flow": flow, "lead": lead }))
        };
        self.draft.clear();
        self.picker_open = false;
        self.flow_open = false;
        self.post(path, body, Some(text), cx);
        cx.notify();
    }

    /// POSTs off the UI thread, then refreshes. A refused send puts the text back.
    fn post(&self, path: &'static str, body: Value, draft: Option<String>, cx: &mut Context<Self>) {
        let port = self.server.port;
        let dirty = self.dirty.clone();
        let body = body.to_string();
        cx.spawn(async move |this: WeakEntity<Self>, cx: &mut AsyncApp| {
            let sent = cx.background_spawn(async move { http(port, "POST", path, Some(&body)) }).await;
            dirty.store(true, Ordering::Relaxed);
            let _ = this.update(cx, |ui, cx| {
                ui.action_error = sent.as_ref().err().map(|e| refusal(e));
                if let (Err(_), Some(text)) = (&sent, draft) {
                    if ui.draft.is_empty() {
                        ui.draft = text;
                    }
                    // A refused new chat stays a new chat: otherwise the window shows the
                    // latest run and the next Enter writes the goal into it.
                    if path == "/api/runs" {
                        ui.new_thread = true;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn refresh_providers(&self, cx: &mut Context<Self>) {
        let port = self.server.port;
        cx.spawn(async move |this: WeakEntity<Self>, cx: &mut AsyncApp| {
            let got = cx.background_spawn(async move { http(port, "GET", "/api/providers?refresh=1", None) }).await;
            let Some(v) = got.ok().and_then(|b| serde_json::from_str::<Value>(&b).ok()) else { return };
            let _ = this.update(cx, |ui, cx| {
                ui.providers = parse_providers(&v);
                cx.notify();
            });
        })
        .detach();
    }

    /// The gear opens settings, and from settings goes back to the chat.
    fn open_settings(&mut self, cx: &mut Context<Self>) {
        if self.view == View::Settings {
            self.view = View::Chat;
            cx.notify();
            return;
        }
        self.view = View::Settings;
        self.refresh_providers(cx);
        cx.notify();
    }

    fn open_chat(&mut self, run: Option<String>, cx: &mut Context<Self>) {
        self.view = View::Chat;
        self.new_thread = run.is_none();
        self.selected = run;
        self.dirty.store(true, Ordering::Relaxed);
        cx.notify();
    }

    /// Text editing for the hand-rolled fields: GPUI ships no input widget.
    /// Returns true when Enter was pressed.
    /// Keys for a text field. With `platform_text` the characters themselves arrive
    /// through `EntityInputHandler` (the OS text input: layouts, dead keys, IME,
    /// dictation, synthetic input), so only enter, escape, backspace and paste are handled here.
    fn edit(target: &mut String, ev: &KeyDownEvent, platform_text: bool, cx: &mut Context<Self>) -> bool {
        let ks = &ev.keystroke;
        if ks.key == "enter" {
            return true;
        }
        // Option (macOS) and AltGr (ctrl+alt on Windows) compose characters such as @.
        if ks.modifiers.platform || (ks.modifiers.control && !ks.modifiers.alt) {
            if ks.key == "v" {
                if let Some(pasted) = cx.read_from_clipboard().and_then(|i| i.text()) {
                    target.push_str(&pasted);
                }
            }
        } else if ks.key == "escape" {
            target.clear();
        } else if ks.key == "backspace" {
            target.pop();
        } else if platform_text {
            // The OS inserts the text through EntityInputHandler right after this event.
        } else if let Some(ch) = ks.key_char.clone().or_else(|| (ks.key.chars().count() == 1).then(|| ks.key.clone())) {
            target.push_str(&ch);
        }
        cx.notify();
        false
    }

    // ── sidebar ────────────────────────────────────────────────────────────

    fn sidebar(&self, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        let st = &self.state;
        let current = self.shown_run().map(|r| r.id.clone());
        let query = self.search.trim().to_lowercase();
        let matching: Vec<_> = st.runs.iter().filter(|r| query.is_empty() || r.goal.to_lowercase().contains(&query)).collect();
        let shown = if self.settled_open || !query.is_empty() { matching.len() } else { matching.len().min(8) };
        let hidden = matching.len() - shown;

        let rows = matching.iter().take(shown).map(|run| {
            let id = run.id.clone();
            let on = Some(&run.id) == current.as_ref();
            div()
                .id(SharedString::from(format!("run-{}", run.id)))
                .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| ui.open_chat(Some(id.clone()), cx)))
                .mx_2()
                .px_2()
                .py_2()
                .rounded_lg()
                .cursor_pointer()
                .bg(if on { SELECTED } else { CLEAR })
                .hover(|el| el.bg(RAISED))
                .flex()
                .items_center()
                .gap_2()
                .child(div().flex_1().min_w_0().truncate().text_size(px(13.5)).text_color(TEXT).child(run.goal.clone()))
                .when(run.status == "running", |el| el.child(div().size(px(6.)).rounded_full().bg(WARNING)))
                .child(div().text_size(px(11.5)).text_color(MUTED).child(relative_time(&run.started_at)))
                .into_any_element()
        });

        let search_focused = self.search_focus.is_focused(window);
        let search_focus = self.search_focus.clone();

        div()
            .id("sidebar")
            .flex()
            .flex_col()
            .w(px(260.))
            .flex_shrink_0()
            .bg(SIDEBAR_BG)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .h(px(44.))
                    .pl(px(TITLE_INSET))
                    .pr_2()
                    .child(icon_button("collapse", "panel-left").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                        ui.sidebar_open = false;
                        cx.notify();
                    })))
                    .child(div().pl_1().text_size(px(13.5)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(TEXT).child("crew"))
                    .child(drag_area()),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .px_2()
                    .pb_2()
                    .child(
                        div()
                            .id("search")
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap_2()
                            .px_2()
                            .py_1()
                            .rounded_lg()
                            .cursor_text()
                            .when(search_focused, |el| el.bg(RAISED))
                            .track_focus(&search_focus)
                            .child(text_input(cx.entity(), search_focus.clone()))
                            .on_mouse_down(MouseButton::Left, cx.listener(move |_, _: &MouseDownEvent, window, cx| window.focus(&search_focus, cx)))
                            .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                                Self::edit(&mut ui.search, ev, true, cx);
                            }))
                            .child(icon("search", 14., MUTED))
                            .when(self.search.is_empty(), |el| el.child(caret(search_focused, "caret-search", 13.)))
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .text_color(if self.search.is_empty() { MUTED } else { TEXT })
                                    .child(if self.search.is_empty() { "Search".to_string() } else { self.search.clone() }),
                            )
                            .when(!self.search.is_empty(), |el| el.child(caret(search_focused, "caret-search", 13.))),
                    )
                    .child(icon_button("new-chat", "square-pen").on_click(cx.listener(|ui, _: &ClickEvent, window, cx| {
                        ui.open_chat(None, cx);
                        window.focus(&ui.composer_focus, cx);
                    }))),
            )
            .child(
                div()
                    .id("run-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_0p5()
                    .children(rows)
                    .when(matching.is_empty(), |el| {
                        el.child(div().px_4().py_2().text_size(px(12.5)).text_color(MUTED).child(if query.is_empty() { "no runs yet" } else { "nothing matches" }))
                    })
                    .when(hidden > 0 || self.settled_open, |el| {
                        el.child(
                            div()
                                .id("settled")
                                .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                    ui.settled_open = !ui.settled_open;
                                    cx.notify();
                                }))
                                .mx_2()
                                .mt_1()
                                .px_2()
                                .py_2()
                                .rounded_lg()
                                .cursor_pointer()
                                .hover(|el| el.bg(RAISED))
                                .flex()
                                .justify_between()
                                .text_size(px(12.5))
                                .text_color(MUTED)
                                .child(if self.settled_open { "Show fewer" } else { "Settled" })
                                .when(!self.settled_open, |el| el.child(hidden.to_string())),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .px_2()
                    .py_2()
                    .border_t_1()
                    .border_color(BORDER)
                    .child(icon_button("settings", "settings").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| ui.open_settings(cx)))),
            )
            .into_any_element()
    }

    // ── header ─────────────────────────────────────────────────────────────

    fn header(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let st = &self.state;
        let repo = repo_name(&st.repo);
        let shown = self.shown_run();
        let title = match (self.view, shown) {
            (View::Settings, _) => "Settings".to_string(),
            (_, Some(run)) => run.goal.clone(),
            _ => "New chat".to_string(),
        };
        let status = if st.offline {
            Some(("offline".to_string(), ERROR))
        } else {
            shown.map(|run| {
                let mut parts = vec![if run.status == "running" { "working".to_string() } else { run.status.clone() }];
                match run.flow.as_str() {
                    "lead" => parts.push(format!("lead: {}", run.lead)),
                    "relay" => parts.push(run.members.join(" → ")),
                    _ => {}
                }
                // shortcut: crew.json's check as it is now, not as it was when this run ran.
                if let Some(check) = &st.check {
                    let outcome = match run.check_passed {
                        Some(true) => " passed",
                        Some(false) => " failed",
                        None => "",
                    };
                    parts.push(format!("check: {check}{outcome}"));
                }
                if !run.ended_at.is_empty() {
                    parts.push(run.ended_at.clone());
                }
                let color = match run.status.as_str() {
                    "running" => WARNING,
                    "done" => GOOD,
                    _ => MUTED,
                };
                (parts.join(" · "), color)
            })
        };
        let live = self.live_run().map(|r| (r.id.clone(), r.mode == "plan"));

        div()
            .flex()
            .items_center()
            .gap_2()
            .h(px(44.))
            .px_3()
            .flex_shrink_0()
            .when(!self.sidebar_open, |el| {
                el.pl(px(TITLE_INSET)).child(icon_button("expand", "panel-left").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                    ui.sidebar_open = true;
                    cx.notify();
                })))
            })
            // The breadcrumb leads back to the chat, from settings or anywhere else.
            .child(
                div()
                    .id("crumb")
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_1()
                    .rounded_md()
                    .cursor_pointer()
                    .hover(|el| el.bg(RAISED))
                    .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                        ui.view = View::Chat;
                        cx.notify();
                    }))
                    .child(repo_tile(&repo))
                    .child(div().text_size(px(13.)).text_color(MUTED).child(repo)),
            )
            .child(div().text_size(px(13.)).text_color(rgba(0xffffff, 0.25)).child("/"))
            .child(div().min_w_0().truncate().text_size(px(13.)).text_color(TEXT).child(title))
            .child(drag_area())
            .when_some(status, |el, (label, color)| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .text_size(px(11.5))
                        .text_color(MUTED)
                        .child(div().size(px(6.)).rounded_full().bg(color))
                        .child(label),
                )
            })
            .when_some(live, |el, (run, planning)| {
                el.child(
                    toggle("run-plan", if planning { "Plan" } else { "Work" }, true).on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        let next = if planning { "work" } else { "plan" };
                        ui.post("/api/mode", json!({ "mode": next, "run": run }), None, cx);
                        if let Some(r) = ui.state.run.as_mut() {
                            r.mode = next.to_string();
                        }
                        cx.notify();
                    })),
                )
            })
            .when(shown.is_some(), |el| {
                el.child(icon_button("panel", "panel-right").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                    ui.panel_open = !ui.panel_open;
                    cx.notify();
                })))
            })
            .into_any_element()
    }

    // ── composer ───────────────────────────────────────────────────────────

    fn composer(&self, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        let st = &self.state;
        let live = self.live_run();
        let thread = self.shown_run();
        let focus = self.composer_focus.clone();
        let focused = focus.is_focused(window);
        let placeholder = if st.stopping {
            "Stopping the run…"
        } else if live.is_some() {
            "Message the crew · @name talks to one of them"
        } else if st.active {
            "The crew is busy with another run"
        } else if thread.is_some() {
            "Continue this chat · @name talks to one of them"
        } else if st.members.is_empty() {
            "Click “Add your first agent” below and choose one with +, then say what to build"
        } else {
            "Ask the crew anything"
        };
        let can_send = !self.draft.trim().is_empty() && !st.stopping && (live.is_some() || (!st.active && (thread.is_some() || !self.picked().is_empty())));

        let input = div()
            .id("composer-input")
            .track_focus(&focus)
            .child(text_input(cx.entity(), focus.clone()))
            .on_mouse_down(MouseButton::Left, cx.listener(move |_, _: &MouseDownEvent, window, cx| window.focus(&focus, cx)))
            .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                if Self::edit(&mut ui.draft, ev, true, cx) {
                    ui.send(cx);
                }
            }))
            .min_h(px(52.))
            .pt_1()
            .cursor_text()
            .flex()
            .items_start()
            // Empty, the caret stands before the hint, so the hint reads as a placeholder and not as typed text.
            .when(self.draft.is_empty(), |el| el.child(caret(focused, "caret-composer", 14.)))
            .child(
                div()
                    .text_size(px(14.))
                    .text_color(if self.draft.is_empty() { MUTED } else { TEXT })
                    .child(if self.draft.is_empty() { placeholder.to_string() } else { self.draft.clone() }),
            )
            .when(!self.draft.is_empty(), |el| el.child(caret(focused, "caret-composer", 14.)));

        div()
            .id("composer")
            .relative()
            .flex()
            .flex_col()
            .gap_2()
            .px_4()
            .pt_3()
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
                    .child(self.crew_button(cx))
                    .when(thread.is_none(), |el| el.child(self.flow_button(cx)))
                    .child(div().flex_1())
                    .when(thread.is_none(), |el| {
                        el.child(toggle("plan", if self.plan { "Plan" } else { "Work" }, true).on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                            ui.plan = !ui.plan;
                            cx.notify();
                        })))
                    })
                    .when(st.active, |el| {
                        // Stops the run the server is running: /api/stop kills the calls in flight.
                        el.child(
                            div()
                                .id("stop")
                                .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                    if !ui.state.stopping {
                                        ui.post("/api/stop", json!({}), None, cx);
                                    }
                                }))
                                .ml_1()
                                .size_8()
                                .rounded_full()
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .bg(if st.stopping { RAISED } else { rgba(0xf87171, 0.16) })
                                .child(icon("square", 11., if st.stopping { MUTED } else { ERROR })),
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
                            .cursor_pointer()
                            .bg(if can_send { WHITE } else { RAISED })
                            .child(icon("arrow-up", 16., if can_send { CANVAS } else { MUTED })),
                    ),
            )
            .when(self.picker_open, |el| el.child(self.crew_picker(cx)))
            .when(self.flow_open && thread.is_none(), |el| el.child(self.flow_menu(cx)))
            .into_any_element()
    }

    /// How the next run organises itself: as equals, under one lead, or as a relay.
    fn flow_button(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let label = match &self.flow {
            Flow::Peers => "Peers".to_string(),
            Flow::Lead(name) => format!("Lead: {name}"),
            Flow::Relay => "Relay".to_string(),
        };
        div()
            .id("flow-button")
            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                ui.flow_open = !ui.flow_open;
                ui.picker_open = false;
                cx.notify();
            }))
            .flex()
            .items_center()
            .gap_1()
            .px_2()
            .py_1()
            .rounded_lg()
            .cursor_pointer()
            .hover(|el| el.bg(RAISED))
            .when(self.flow_open, |el| el.bg(RAISED))
            .text_size(px(13.))
            .text_color(MUTED)
            .child(label)
            .child(icon("chevron-down", 14., MUTED))
            .into_any_element()
    }

    fn flow_menu(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let picked: Vec<String> = self.picked().iter().map(|m| m.name.clone()).collect();
        let mut options = vec![(Flow::Peers, "Peers".to_string(), "Equals: each one takes work from the board".to_string())];
        for name in &picked {
            options.push((Flow::Lead(name.clone()), format!("Lead: {name}"), format!("{name} plans, hands out the work and reviews it")));
        }
        if picked.len() > 1 {
            options.push((Flow::Relay, "Relay".to_string(), format!("{}, each handing over to the next", picked.join(" → "))));
        }
        let rows = options.into_iter().enumerate().map(|(i, (flow, title, about))| {
            let chosen = self.flow == flow;
            div()
                .id(("flow", i))
                .flex()
                .items_center()
                .gap_2()
                .px_2()
                .py_1p5()
                .rounded_md()
                .cursor_pointer()
                .hover(|el| el.bg(RAISED))
                .child(div().w(px(14.)).when(chosen, |el| el.child(icon("check", 14., TEXT))))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .child(div().text_size(px(13.)).text_color(TEXT).child(title))
                        .child(div().text_size(px(11.5)).text_color(MUTED).child(about)),
                )
                .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                    ui.flow = flow.clone();
                    ui.flow_open = false;
                    cx.notify();
                }))
        });
        deferred(
            div()
                .id("flow-menu")
                .occlude()
                .absolute()
                .bottom(px(56.))
                .left(px(140.))
                .w(px(340.))
                .p_1()
                .bg(SURFACE)
                .border_1()
                .border_color(BORDER2)
                .rounded_xl()
                .shadow_lg()
                .flex()
                .flex_col()
                .child(div().px_2().pt_1().pb_1().text_size(px(11.5)).text_color(MUTED).child("How the crew works"))
                .children(rows),
        )
        .with_priority(1)
        .into_any_element()
    }

    /// Where T3 picks a model: the AIs that take this run (or, during a run, the ones in it).
    fn crew_button(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let in_run: Vec<&Member> = match self.shown_run() {
            Some(run) => self.state.members.iter().filter(|m| run.members.contains(&m.name)).collect(),
            None => self.picked(),
        };
        let label = match in_run.as_slice() {
            [] if self.state.members.is_empty() => "Add your first agent".to_string(),
            [] => "Pick the crew".to_string(),
            [one] => one.name.clone(),
            many => format!("Crew · {}", many.len()),
        };
        div()
            .id("crew-button")
            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                ui.picker_open = !ui.picker_open;
                ui.flow_open = false;
                if ui.picker_open {
                    ui.refresh_providers(cx);
                }
                cx.notify();
            }))
            .flex()
            .items_center()
            .gap_1p5()
            .px_2()
            .py_1()
            .rounded_lg()
            .cursor_pointer()
            .hover(|el| el.bg(RAISED))
            .when(self.picker_open, |el| el.bg(RAISED))
            .child(div().flex().children(in_run.iter().enumerate().map(|(i, m)| {
                div().when(i > 0, |el| el.ml(px(-5.))).child(avatar(&m.name, &m.provider, 18.))
            })))
            .child(div().text_size(px(13.)).text_color(TEXT).child(label))
            .child(icon("chevron-down", 14., MUTED))
            .into_any_element()
    }

    /// The popover above the composer: who joins the next run and how hard each one thinks.
    /// In a chat it lists that chat's crew instead, and a click starts "@name".
    fn crew_picker(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let live = self.shown_run().map(|r| r.members.clone());
        let rows = self.state.members.iter().filter(|m| live.as_ref().is_none_or(|run| run.contains(&m.name))).map(|m| {
            let name = m.name.clone();
            let on = !self.benched.contains(&m.name);
            let levels = self.state.efforts.get(&m.provider).cloned().unwrap_or_default();
            let effort = self.effort.get(&m.name).or(m.effort.as_ref()).cloned();
            let detail = m.model.clone().unwrap_or_else(|| m.provider.clone());
            let in_run = live.is_some();
            let row = div()
                .id(SharedString::from(format!("pick-{}", m.name)))
                .on_click(cx.listener(move |ui, _: &ClickEvent, window, cx| {
                    if in_run {
                        ui.draft = format!("@{name} {}", ui.draft.trim_start());
                        ui.picker_open = false;
                        window.focus(&ui.composer_focus, cx);
                    } else if !ui.benched.remove(&name) {
                        ui.benched.insert(name.clone());
                    }
                    cx.notify();
                }))
                .flex()
                .items_center()
                .gap_2()
                .px_2()
                .py_1p5()
                .rounded_lg()
                .cursor_pointer()
                .hover(|el| el.bg(RAISED))
                .when(!in_run, |el| el.child(checkbox(on)))
                .child(avatar(&m.name, &m.provider, 20.))
                .child(div().text_size(px(13.)).text_color(TEXT).child(m.name.clone()))
                .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(MUTED).child(detail))
                .when(!in_run && !levels.is_empty(), |el| {
                    let name = m.name.clone();
                    el.child(
                        div()
                            .id(SharedString::from(format!("effort-{}", m.name)))
                            .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                                cx.stop_propagation();
                                ui.effort_open = if ui.effort_open.as_deref() == Some(name.as_str()) { None } else { Some(name.clone()) };
                                cx.notify();
                            }))
                            .flex()
                            .items_center()
                            .gap_1()
                            .px_2()
                            .py_0p5()
                            .rounded_md()
                            .border_1()
                            .border_color(BORDER)
                            .text_size(px(11.5))
                            .text_color(MUTED)
                            .hover(|el| el.text_color(TEXT))
                            .child(effort.clone().unwrap_or_else(|| "effort".into()))
                            .child(icon("chevron-down", 12., MUTED)),
                    )
                })
                .into_any_element();
            let open = !in_run && self.effort_open.as_deref() == Some(m.name.as_str());
            let choices = std::iter::once(None).chain(levels.iter().cloned().map(Some)).map(|level| {
                let name = m.name.clone();
                let chosen = level == effort;
                div()
                    .id(SharedString::from(format!("level-{}-{}", m.name, level.as_deref().unwrap_or("default"))))
                    .on_click(cx.listener({
                        let level = level.clone();
                        move |ui, _: &ClickEvent, _, cx| {
                            match &level {
                                Some(l) => ui.effort.insert(name.clone(), l.clone()),
                                None => ui.effort.remove(&name),
                            };
                            ui.effort_open = None;
                            cx.notify();
                        }
                    }))
                    .px_2()
                    .py_0p5()
                    .rounded_md()
                    .cursor_pointer()
                    .text_size(px(11.5))
                    .text_color(if chosen { TEXT } else { MUTED })
                    .when(chosen, |el| el.bg(SELECTED))
                    .hover(|el| el.bg(SELECTED).text_color(TEXT))
                    .child(level.unwrap_or_else(|| "default".into()))
            });
            div().child(row).when(open, |el| el.child(div().flex().flex_wrap().gap_1().pl(px(52.)).pr_2().pb_1p5().children(choices))).into_any_element()
        });

        // Installed CLIs that are not in the crew yet: one click gives them a seat in crew.json.
        let seated: HashSet<&str> = self.state.members.iter().map(|m| m.provider.as_str()).collect();
        let addable: Vec<gpui::AnyElement> = self
            .providers
            .iter()
            .filter(|p| live.is_none() && p.installed && p.signed_in != Some(false) && !seated.contains(p.id.as_str()))
            .map(|p| {
                let id = p.id.clone();
                div()
                    .id(SharedString::from(format!("add-{}", p.id)))
                    .on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                        ui.post("/api/members", json!({ "provider": id }), None, cx);
                    }))
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_2()
                    .py_1p5()
                    .rounded_lg()
                    .cursor_pointer()
                    .hover(|el| el.bg(SELECTED))
                    .child(div().size(px(16.)).flex().items_center().justify_center().text_color(MUTED).child("+"))
                    .child(avatar(&p.id, &p.id, 20.))
                    .child(div().text_size(px(13.)).text_color(TEXT).child(p.label.clone()))
                    .into_any_element()
            })
            .collect();
        let has_addable = !addable.is_empty();

        deferred(
            div()
                .id("crew-picker")
                .occlude()
                .absolute()
                .bottom_full()
                .mb_2()
                .left_0()
                .w(px(340.))
                .p_1()
                .flex()
                .flex_col()
                .bg(RAISED)
                .border_1()
                .border_color(BORDER2)
                .rounded_xl()
                .shadow_lg()
                .child(
                    div()
                        .px_2()
                        .pt_1()
                        .pb_1()
                        .text_size(px(11.5))
                        .text_color(MUTED)
                        .child(if live.is_some() { "Talk to one of them" } else { "Who works on this" }),
                )
                .children(rows)
                .when(has_addable, |el| {
                    el.child(div().mx_2().my_1().h(px(1.)).bg(BORDER))
                        .child(div().px_2().pt_1().pb_1().text_size(px(11.5)).text_color(MUTED).child("Add to the crew"))
                        .children(addable)
                })
                // In a chat too: more providers are always one click away.
                .map(|el| {
                    el.child(div().mx_2().my_1().h(px(1.)).bg(BORDER)).child(
                        div()
                            .id("more-providers")
                            .on_click(cx.listener(|ui, _: &ClickEvent, _, cx| {
                                ui.picker_open = false;
                                ui.open_settings(cx);
                            }))
                            .flex()
                            .items_center()
                            .gap_2()
                            .px_2()
                            .py_1p5()
                            .rounded_lg()
                            .cursor_pointer()
                            .hover(|el| el.bg(SELECTED))
                            .child(icon("settings", 14., MUTED))
                            .child(div().text_size(px(12.5)).text_color(MUTED).child("Providers and sign-in…")),
                    )
                }),
        )
        .with_priority(1)
        .into_any_element()
    }

    /// Under the composer, as in T3: the folder, the branch and what the crew may do.
    fn context_row(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let st = &self.state;
        let picked: Vec<String> = self.picked().iter().map(|m| m.name.clone()).collect();
        let full = self.picked().iter().any(|m| m.full_access);
        let personal = self.picked().iter().all(|m| m.personal);
        let item = |name: &'static str, label: String| {
            div().flex().items_center().gap_1p5().child(icon(name, 13., MUTED)).child(label)
        };
        let clickable = |el: gpui::Div, id: &'static str| el.id(id).px_1p5().py_0p5().rounded_md().cursor_pointer().hover(|el| el.bg(RAISED).text_color(TEXT));
        div()
            .flex()
            .items_center()
            .gap_4()
            .px_2()
            .pt_2()
            .text_size(px(12.))
            .text_color(MUTED)
            .child(clickable(item("folder", repo_name(&st.repo)), "folder").on_click(cx.listener(|_, _: &ClickEvent, _, cx| {
                let chosen = cx.prompt_for_paths(PathPromptOptions { files: false, directories: true, multiple: false, prompt: Some("Open".into()) });
                cx.spawn(async move |_, _: &mut AsyncApp| {
                    if let Ok(Ok(Some(paths))) = chosen.await {
                        if let (Some(dir), Ok(exe)) = (paths.first(), std::env::current_exe()) {
                            // shortcut: another folder opens in a window of its own; this one keeps its server and runs.
                            let _ = std::process::Command::new(exe).arg(dir).spawn();
                        }
                    }
                })
                .detach();
            })))
            .child(div().flex_1())
            .when_some(st.branch.clone(), |el, branch| el.child(item("git-branch", branch)))
            .child({
                let picked = picked.clone();
                clickable(item("settings", if personal { "Your setup".into() } else { "Clean setup".into() }), "personal").on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                    if picked.is_empty() {
                        ui.action_error = Some("Pick the crew first: the setup belongs to its members.".into());
                        cx.notify();
                        return;
                    }
                    for m in ui.state.members.iter_mut().filter(|m| picked.contains(&m.name)) {
                        m.personal = !personal;
                    }
                    ui.post("/api/personal", json!({ "members": picked, "on": !personal }), None, cx);
                    cx.notify();
                }))
            })
            .child(
                clickable(item("shield", if full { "Full access".into() } else { "Edits only".into() }), "permission").on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                    if picked.is_empty() {
                        ui.action_error = Some("Pick the crew first: permissions belong to its members.".into());
                        cx.notify();
                        return;
                    }
                    let next = if full { "edits" } else { "full" };
                    for m in ui.state.members.iter_mut().filter(|m| picked.contains(&m.name)) {
                        m.full_access = !full;
                    }
                    ui.post("/api/permission", json!({ "members": picked, "permission": next }), None, cx);
                    cx.notify();
                })),
            )
            .into_any_element()
    }

    // ── side panel ─────────────────────────────────────────────────────────

    fn side_panel(&self, run: &RunDetail, cx: &mut Context<Self>) -> gpui::AnyElement {
        let tab = |id: &'static str, label: String, this: Tab| {
            toggle(id, label, self.tab == this).on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                ui.tab = this;
                cx.notify();
            }))
        };
        div()
            .flex()
            .flex_col()
            .w(px(360.))
            .flex_shrink_0()
            .border_l_1()
            .border_color(BORDER)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .h(px(44.))
                    .px_3()
                    .child(tab("tab-board", format!("Board · {}", run.tasks.len()), Tab::Board))
                    .child(tab("tab-changes", "Changes".into(), Tab::Changes)),
            )
            .child(
                div().id("pane").flex_1().min_h_0().overflow_y_scroll().px_3().pb_3().child(match self.tab {
                    Tab::Board => panel::board(run),
                    Tab::Changes => panel::changes(self.state.diff.as_ref(), &run.worktrees),
                }),
            )
            .into_any_element()
    }

    // ── settings ───────────────────────────────────────────────────────────

    fn settings(&self, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        let login = self.state.login.clone().filter(|l| l.status != "none");
        let rows: Vec<_> = self.providers.iter().map(|p| self.provider_row(p, cx)).collect();
        let login = login.map(|login| self.login_card(&login, cx, window));

        div()
            .id("settings")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            // A column, not a centred row: a row stretches the page to the pane's height, so nothing overflows and it never scrolls.
            .flex()
            .flex_col()
            .items_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(680.))
                    .px_6()
                    .py_8()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .child(div().flex_1().text_size(px(20.)).text_color(TEXT).child("Providers"))
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .child(button("refresh", "Refresh").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| ui.refresh_providers(cx))))
                                    .child(button("back", "Back to chat").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| ui.open_settings(cx)))),
                            ),
                    )
                    .child(div().text_size(px(13.)).text_color(MUTED).child(
                        "Every agent CLI crew can put in your crew. Each one keeps its own sign-in: crew runs its login and never sees the credential.",
                    ))
                    .when_some(self.notice.clone(), |el, notice| {
                        el.child(div().px_4().py_3().rounded_xl().bg(SURFACE).border_1().border_color(BORDER2).text_size(px(13.)).text_color(TEXT).child(notice))
                    })
                    .children(login)
                    .child(
                        div()
                            .mt_2()
                            .flex()
                            .flex_col()
                            .bg(SURFACE)
                            .border_1()
                            .border_color(BORDER)
                            .rounded_xl()
                            .when(self.providers.is_empty(), |el| {
                                el.child(div().px_4().py_3().text_size(px(13.)).text_color(MUTED).child("asking the CLIs…"))
                            })
                            .children(rows),
                    )
                    .child(self.add_provider_form(cx, window)),
            )
            .into_any_element()
    }

    fn provider_row(&self, p: &Provider, cx: &mut Context<Self>) -> gpui::AnyElement {
        let (status, color) = match (p.installed, p.signed_in) {
            (false, _) => (p.install.clone().map_or("not installed".to_string(), |how| format!("not installed · {how}")), MUTED),
            (true, Some(true)) => {
                let who = [p.account.clone(), p.plan.clone()].into_iter().flatten().collect::<Vec<_>>().join(" · ");
                (if who.is_empty() { "signed in".into() } else { format!("signed in · {who}") }, GOOD)
            }
            (true, Some(false)) => (p.note.clone().unwrap_or_else(|| "not signed in".into()), WARNING),
            (true, None) => (p.note.clone().unwrap_or_else(|| "installed".into()), MUTED),
        };
        let action = match (p.installed, p.signed_in) {
            (true, Some(true)) if p.can_sign_out => Some(("Sign out", "/api/logout")),
            (true, Some(true)) => None,
            (true, _) if p.can_sign_in => Some(("Sign in", "/api/login")),
            (false, _) if p.install.is_some() => Some(("Install", "/api/install")),
            _ => None,
        };
        let id = p.id.clone();
        let label = p.label.clone();
        let terminal = p.terminal;
        div()
            .flex()
            .items_center()
            .gap_3()
            .px_4()
            .py_3()
            .border_b_1()
            .border_color(BORDER)
            .child(avatar(&p.id, &p.id, 28.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .items_center()
                            .child(div().text_size(px(13.5)).text_color(TEXT).child(p.label.clone()))
                            .when(p.user, |el| el.child(div().text_size(px(11.)).text_color(MUTED).child("yours"))),
                    )
                    .child(div().truncate().text_size(px(12.)).text_color(color).child(status)),
            )
            .when_some(action, |el, (text, path)| {
                let id = id.clone();
                el.child(button(SharedString::from(format!("auth-{}", p.id)), text).on_click(cx.listener(move |ui, _: &ClickEvent, window, cx| {
                    ui.post(path, json!({ "provider": id }), None, cx);
                    ui.notice = None;
                    if path == "/api/login" && terminal {
                        ui.notice = Some(format!("Finish signing in to {label} in the terminal window that opened, then press Refresh."));
                    } else if path == "/api/install" {
                        ui.notice = Some(format!("Installing {label} in the terminal window that opened (or the download page). Press Refresh when it is done."));
                    } else if path == "/api/login" {
                        ui.code.clear();
                        window.focus(&ui.code_focus, cx);
                    } else {
                        ui.refresh_providers(cx);
                    }
                    cx.notify();
                })))
            })
            .when(p.user, |el| {
                let id = p.id.clone();
                el.child(button(SharedString::from(format!("remove-{}", p.id)), "Remove").on_click(cx.listener(move |ui, _: &ClickEvent, _, cx| {
                    ui.post("/api/providers/remove", json!({ "id": id }), None, cx);
                    ui.refresh_providers(cx);
                })))
            })
            .into_any_element()
    }

    /// Any CLI that takes a prompt can join: a name, how to run it, and optionally how it signs in.
    fn add_provider_form(&self, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        const FIELDS: [(&str, &str); 4] = [
            ("Name", "My agent"),
            ("Run", "my-agent --print {prompt}    ({prompt} is the prompt; without it, the prompt goes on stdin)"),
            ("Sign in", "my-agent login    (optional, opens in a terminal)"),
            ("Status", "my-agent whoami    (optional: exits 0 when signed in, prints the account)"),
        ];
        let fields = FIELDS.iter().enumerate().map(|(i, (label, hint))| {
            div()
                .flex()
                .items_center()
                .gap_3()
                .child(div().w(px(64.)).flex_shrink_0().text_size(px(12.5)).text_color(MUTED).child(*label))
                .child(self.text_field(i, hint, cx, window))
        });
        div()
            .mt_4()
            .p_4()
            .flex()
            .flex_col()
            .gap_2()
            .bg(SURFACE)
            .border_1()
            .border_color(BORDER)
            .rounded_xl()
            .child(div().text_size(px(13.5)).text_color(TEXT).child("Add your own"))
            .children(fields)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .pt_1()
                    .child(div().flex_1().text_size(px(12.)).text_color(ERROR).children(self.form_error.clone()))
                    .child(button("save-provider", "Add provider").on_click(cx.listener(|ui, _: &ClickEvent, _, cx| ui.save_provider(cx)))),
            )
            .into_any_element()
    }

    fn text_field(&self, i: usize, hint: &str, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        let focus = self.form_focus[i].clone();
        let focused = focus.is_focused(window);
        let value = self.form[i].clone();
        div()
            .id(("field", i))
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .px_3()
            .py_1p5()
            .rounded_lg()
            .border_1()
            .border_color(if focused { BORDER2 } else { BORDER })
            .bg(CANVAS)
            .cursor_text()
            .track_focus(&focus)
            .on_mouse_down(MouseButton::Left, cx.listener(move |_, _: &MouseDownEvent, window, cx| window.focus(&focus, cx)))
            .on_key_down(cx.listener(move |ui, ev: &KeyDownEvent, _, cx| {
                if Self::edit(&mut ui.form[i], ev, false, cx) {
                    ui.save_provider(cx);
                }
            }))
            .when(value.is_empty(), |el| el.child(caret(focused, ("caret-field", i), 12.5)))
            .child(
                div()
                    .truncate()
                    .text_size(px(12.5))
                    .font_family("monospace")
                    .text_color(if value.is_empty() { rgba(0xffffff, 0.3) } else { TEXT })
                    .child(if value.is_empty() { hint.to_string() } else { value.clone() }),
            )
            .when(!value.is_empty(), |el| el.child(caret(focused, ("caret-field", i), 12.5)))
            .into_any_element()
    }

    fn save_provider(&mut self, cx: &mut Context<Self>) {
        let [name, run, login, status] = self.form.clone().map(|f| f.trim().to_string());
        let id: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '-' }).collect();
        let id = id.trim_matches('-').to_string();
        if id.is_empty() || run.is_empty() {
            self.form_error = Some("A name and a run command are needed.".into());
            cx.notify();
            return;
        }
        let body = json!({ "id": id, "label": name, "run": run, "login": login, "status": status }).to_string();
        let port = self.server.port;
        cx.spawn(async move |this: WeakEntity<Self>, cx: &mut AsyncApp| {
            let saved = cx.background_spawn(async move { http(port, "POST", "/api/providers", Some(&body)) }).await;
            let _ = this.update(cx, |ui, cx| {
                match saved.as_deref().map(|b| serde_json::from_str::<Value>(b)) {
                    Ok(Ok(v)) => {
                        ui.providers = parse_providers(&v);
                        ui.form = Default::default();
                        ui.form_error = None;
                    }
                    Ok(Err(e)) => ui.form_error = Some(e.to_string()),
                    // The server answers {"error": "..."} on a bad spec.
                    Err(e) => ui.form_error = Some(e.split_once('{').and_then(|(_, rest)| serde_json::from_str::<Value>(&format!("{{{rest}")).ok())
                        .and_then(|v| v["error"].as_str().map(str::to_string)).unwrap_or_else(|| e.clone())),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// A sign-in in progress: the CLI's output, its link, and a box for the code it waits for.
    fn login_card(&self, login: &crate::state::Login, cx: &mut Context<Self>, window: &Window) -> gpui::AnyElement {
        let url = login.output.split_whitespace().find(|w| w.starts_with("https://")).map(str::to_string);
        let tail: String = login.output.lines().rev().take(12).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        let waiting = login.status == "running";
        let focus = self.code_focus.clone();
        let focused = focus.is_focused(window);
        let title = match login.status.as_str() {
            "running" => format!("Signing in to {}", login.provider),
            "done" => format!("Signed in to {}", login.provider),
            _ => format!("Signing in to {} failed", login.provider),
        };
        div()
            .mt_2()
            .p_4()
            .flex()
            .flex_col()
            .gap_3()
            .bg(SURFACE)
            .border_1()
            .border_color(BORDER)
            .rounded_xl()
            .child(div().text_size(px(13.5)).text_color(TEXT).child(title))
            .when(!tail.is_empty(), |el| {
                el.child(
                    div()
                        .p_3()
                        .bg(CANVAS)
                        .rounded_lg()
                        .text_size(px(11.5))
                        .font_family("monospace")
                        .text_color(MUTED)
                        .child(tail),
                )
            })
            .when(waiting, |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .when_some(url, |el, url| {
                            el.child(
                                div()
                                    .id("open-link")
                                    .on_click(move |_, _, _| open_url(&url))
                                    .flex()
                                    .items_center()
                                    .gap_1p5()
                                    .px_3()
                                    .py_1()
                                    .rounded_lg()
                                    .bg(WHITE)
                                    .cursor_pointer()
                                    .text_size(px(12.5))
                                    .text_color(CANVAS)
                                    .child(icon("external-link", 13., CANVAS))
                                    .child("Open in browser"),
                            )
                        })
                        .child(
                            div()
                                .id("code")
                                .flex_1()
                                .flex()
                                .items_center()
                                .px_3()
                                .py_1()
                                .rounded_lg()
                                .border_1()
                                .border_color(if focused { BORDER2 } else { BORDER })
                                .cursor_text()
                                .track_focus(&focus)
                                .child(text_input(cx.entity(), focus.clone()))
                                .on_mouse_down(MouseButton::Left, cx.listener(move |_, _: &MouseDownEvent, window, cx| window.focus(&focus, cx)))
                                .on_key_down(cx.listener(|ui, ev: &KeyDownEvent, _, cx| {
                                    if Self::edit(&mut ui.code, ev, true, cx) && !ui.code.trim().is_empty() {
                                        let provider = ui.state.login.as_ref().map(|l| l.provider.clone());
                                        ui.post("/api/login/input", json!({ "provider": provider, "text": ui.code.trim() }), None, cx);
                                        ui.code.clear();
                                    }
                                }))
                                .when(self.code.is_empty(), |el| el.child(caret(focused, "caret-code", 12.5)))
                                .child(
                                    div()
                                        .text_size(px(12.5))
                                        .text_color(if self.code.is_empty() { MUTED } else { TEXT })
                                        .child(if self.code.is_empty() { "Paste the code here, then Enter".to_string() } else { self.code.clone() }),
                                )
                                .when(!self.code.is_empty(), |el| el.child(caret(focused, "caret-code", 12.5))),
                        ),
                )
            })
            .into_any_element()
    }
}

/// Registers the window's text input for one field while it has focus.
fn text_input(entity: Entity<AppUi>, focus: FocusHandle) -> impl IntoElement {
    canvas(|_, _, _| {}, move |bounds, _, window, cx| window.handle_input(&focus, ElementInputHandler::new(bounds, entity), cx))
        .absolute()
        .size_full()
}

/// UTF-16 offsets (what the OS speaks) to byte offsets in `text`, clamped to char boundaries.
fn byte_offset(text: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (i, ch) in text.char_indices() {
        if units >= utf16 {
            return i;
        }
        units += ch.len_utf16();
    }
    text.len()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

impl AppUi {
    /// The text field that has focus; the caret always sits at its end.
    fn focused_text(&mut self, window: &Window) -> Option<&mut String> {
        if self.composer_focus.is_focused(window) {
            Some(&mut self.draft)
        } else if self.search_focus.is_focused(window) {
            Some(&mut self.search)
        } else if self.code_focus.is_focused(window) {
            Some(&mut self.code)
        } else {
            None
        }
    }

    /// Replace `range` (UTF-16), else the composing text, else nothing at the end, with `text`; returns its byte range.
    fn splice(&mut self, range: Option<Range<usize>>, text: &str, window: &Window) -> Option<Range<usize>> {
        let marked = self.marked.take();
        let field = self.focused_text(window)?;
        let range = match range {
            Some(r) => byte_offset(field, r.start)..byte_offset(field, r.end),
            None => marked.filter(|m| m.end <= field.len()).unwrap_or(field.len()..field.len()),
        };
        field.replace_range(range.clone(), text);
        Some(range.start..range.start + text.len())
    }
}

impl EntityInputHandler for AppUi {
    fn text_for_range(&mut self, range: Range<usize>, actual: &mut Option<Range<usize>>, window: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let field = self.focused_text(window)?;
        let bytes = byte_offset(field, range.start)..byte_offset(field, range.end);
        actual.replace(utf16_len(&field[..bytes.start])..utf16_len(&field[..bytes.end]));
        Some(field[bytes].to_string())
    }

    fn selected_text_range(&mut self, _: bool, window: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        let end = utf16_len(self.focused_text(window)?);
        Some(UTF16Selection { range: end..end, reversed: false })
    }

    fn marked_text_range(&self, window: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        let marked = self.marked.clone()?;
        let field = if self.composer_focus.is_focused(window) {
            &self.draft
        } else if self.search_focus.is_focused(window) {
            &self.search
        } else if self.code_focus.is_focused(window) {
            &self.code
        } else {
            return None;
        };
        let text = field.get(..marked.end)?;
        Some(utf16_len(&text[..marked.start])..utf16_len(text))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.splice(range, text, window);
        cx.notify();
    }

    fn replace_and_mark_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, _: Option<Range<usize>>, window: &mut Window, cx: &mut Context<Self>) {
        self.marked = self.splice(range, text, window).filter(|_| !text.is_empty());
        cx.notify();
    }

    fn bounds_for_range(&mut self, _: Range<usize>, element: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        // The IME window opens under the field; text positions are not laid out per character here.
        Some(element)
    }

    fn character_index_for_point(&mut self, _: gpui::Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
}

impl Render for AppUi {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // AppKit may restore an old frame and hand us a sliver of a window.
        if !self.sized {
            self.sized = true;
            if window.viewport_size().width < px(900.) || window.viewport_size().height < px(600.) {
                window.resize(size(px(1280.), px(832.)));
            }
        }

        let run = self.shown_run().cloned();
        let composer = self.composer(cx, window);
        let context_row = self.context_row(cx);
        // A broken crew.json stops every run, so it outranks the last run's failure.
        let error = self.action_error.clone().or_else(|| self.state.config_error.clone()).or_else(|| {
            self.state.error.clone().filter(|_| self.live_run().is_none()).map(|e| format!("The last run failed: {e}"))
        });

        let body = match (self.view, &run) {
            (View::Settings, _) => self.settings(cx, window),
            (View::Chat, Some(run)) => div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .child(
                    div()
                        .id("conversation")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .flex()
                        .justify_center()
                        .child(div().w_full().max_w(px(820.)).px_6().py_4().child(timeline(run, &self.state.members, &self.work_open, cx))),
                )
                .child(div().flex().justify_center().child(div().w_full().max_w(px(820.)).px_6().pb_4().child(composer).child(context_row)))
                .into_any_element(),
            (View::Chat, None) => div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .px_6()
                .child(
                    div()
                        .text_size(px(30.))
                        .text_color(TEXT)
                        .child(format!("What should the crew build in {}?", repo_name(&self.state.repo))),
                )
                .child(
                    div()
                        .w_full()
                        .max_w(px(720.))
                        .mt_8()
                        .when_some(error, |el, e| {
                            el.child(div().mb_2().px_2().text_size(px(12.5)).text_color(ERROR).child(e))
                        })
                        .child(composer)
                        .child(context_row),
                )
                .into_any_element(),
        };

        div()
            .relative()
            .flex()
            .size_full()
            .bg(CANVAS)
            .text_color(TEXT)
            // An open menu closes on a click anywhere else: this layer sits under the menus and over the rest.
            .when(self.picker_open || self.flow_open, |el| {
                el.child(
                    deferred(div().id("backdrop").absolute().inset_0().occlude().on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|ui, _: &MouseDownEvent, _, cx| {
                            ui.picker_open = false;
                            ui.flow_open = false;
                            ui.effort_open = None;
                            cx.notify();
                        }),
                    ))
                    .with_priority(0),
                )
            })
            .when(self.sidebar_open, |el| el.child(self.sidebar(cx, window)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .border_l_1()
                    .border_color(BORDER)
                    .child(self.header(cx))
                    .child(body),
            )
            .when_some(run.filter(|_| self.panel_open && self.view == View::Chat), |el, run| el.child(self.side_panel(&run, cx)))
    }
}

// ── small pieces ───────────────────────────────────────────────────────────

/// Empty title-bar space that drags the window, so buttons beside it stay clickable.
fn drag_area() -> gpui::Div {
    div().flex_1().h_full().on_mouse_down(MouseButton::Left, |_: &MouseDownEvent, window: &mut Window, _| window.start_window_move())
}

/// The server's own reason for a refused request, out of `http`'s "HTTP/1.1 500 … {"error": …}".
fn refusal(err: &str) -> String {
    err.find('{')
        .and_then(|i| serde_json::from_str::<Value>(&err[i..]).ok())
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| err.to_string())
}

fn icon_button(id: &'static str, name: &'static str) -> Stateful<gpui::Div> {
    div()
        .id(id)
        .size_7()
        .flex()
        .items_center()
        .justify_center()
        .rounded_md()
        .cursor_pointer()
        .hover(|el| el.bg(RAISED))
        .child(icon(name, 16., MUTED))
}

fn toggle(id: impl Into<ElementId>, label: impl Into<SharedString>, on: bool) -> Stateful<gpui::Div> {
    div()
        .id(id)
        .px_2()
        .py_1()
        .rounded_lg()
        .cursor_pointer()
        .text_size(px(12.5))
        .text_color(if on { TEXT } else { MUTED })
        .when(on, |el| el.bg(SELECTED))
        .hover(|el| el.text_color(TEXT))
        .child(label.into())
}

fn button(id: impl Into<ElementId>, label: &'static str) -> Stateful<gpui::Div> {
    div()
        .id(id)
        .flex_shrink_0()
        .px_3()
        .py_1()
        .rounded_lg()
        .border_1()
        .border_color(BORDER2)
        .cursor_pointer()
        .text_size(px(12.5))
        .text_color(TEXT)
        .hover(|el| el.bg(SELECTED))
        .child(label)
}

fn checkbox(on: bool) -> gpui::Div {
    div()
        .size(px(16.))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded_sm()
        .border_1()
        .border_color(if on { WHITE } else { BORDER2 })
        .when(on, |el| el.bg(WHITE).child(icon("check", 12., CANVAS)))
}

fn repo_tile(repo: &str) -> gpui::Div {
    div()
        .size(px(18.))
        .flex_shrink_0()
        .rounded_sm()
        .border_1()
        .border_color(BORDER2)
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(8.5))
        .text_color(MUTED)
        .child(repo.chars().filter(|c| c.is_alphanumeric()).take(2).collect::<String>().to_uppercase())
}

fn open_url(url: &str) {
    let (cmd, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("open", &[])
    } else if cfg!(windows) {
        ("cmd", &["/c", "start", ""])
    } else {
        ("xdg-open", &[])
    };
    let _ = std::process::Command::new(cmd).args(args).arg(url).spawn();
}

/// The folder name of a repo path, for titles.
pub fn repo_name(repo: &str) -> String {
    std::path::Path::new(repo).file_name().map_or_else(|| repo.to_string(), |n| n.to_string_lossy().into_owned())
}

/// "now", "15m", "2h", "1d" since an ISO timestamp.
fn relative_time(iso: &str) -> String {
    let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return String::new();
    };
    let num = |start: usize, len: usize| iso.get(start..start + len).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
    let at = days_from_civil(num(0, 4), num(5, 2), num(8, 2)) * 86_400 + num(11, 2) * 3600 + num(14, 2) * 60;
    match (now.as_secs() as i64 - at).max(0) {
        d if d < 60 => "now".into(),
        d if d < 3600 => format!("{}m", d / 60),
        d if d < 86_400 => format!("{}h", d / 3600),
        d => format!("{}d", d / 86_400),
    }
}

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_offsets_land_on_char_boundaries() {
        let text = "año 😀!";
        assert_eq!(byte_offset(text, 0), 0);
        assert_eq!(byte_offset(text, 2), 3, "ñ is one UTF-16 unit and two bytes");
        assert_eq!(byte_offset(text, 4), 5);
        assert_eq!(byte_offset(text, 6), 9, "the emoji is two UTF-16 units and four bytes");
        assert_eq!(byte_offset(text, 99), text.len());
        assert_eq!(utf16_len(text), 7);
    }

    #[test]
    fn civil_days_match_known_dates() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
        assert_eq!(days_from_civil(2026, 12, 13), 20_800);
    }

    #[test]
    fn a_refused_click_shows_the_servers_reason() {
        assert_eq!(refusal("HTTP/1.1 500 Internal Server Error {\"error\":\"Unexpected token\"}"), "Unexpected token");
        assert_eq!(refusal("connection refused"), "connection refused");
    }
}
