//! The group chat: messages and turns merged into one thread, and @mentions.

use crate::app::AppUi;
use crate::state::{Member, RunDetail};
#[cfg(test)]
use crate::state::{Message, Turn};
use crate::theme::*;
use gpui::prelude::*;
use gpui::{div, ease_in_out, px, Animation, AnimationExt, Context};
use std::collections::HashSet;
use std::time::Duration;

/// The group chat: your goal and messages on the right, and every peer on the
/// left under its own name and icon. What the peers did and told each other
/// folds into one "worked" row per stretch; what they ask you, and failures,
/// stay in view. `open` holds the stretches you unfolded.
pub fn timeline(run: &RunDetail, members: &[Member], open: &HashSet<String>, cx: &mut Context<AppUi>) -> gpui::AnyElement {
    let provider_of = |name: &str| members.iter().find(|m| m.name == name).map(|m| m.provider.clone()).unwrap_or_default();
    // `quiet`: a step inside an unfolded "worked" stretch, drawn as a thought rather than a message.
    let row = |entry: Entry, quiet: bool| match entry {
        Entry::You { body, to } => you_bubble(&body, to.as_deref()),
        Entry::Said { from, to, task, body } => {
            let tag = if to == "human" { "asks you".to_string() } else { format!("→ {to}") };
            peer_row(&from, &provider_of(&from), tag, task, &body, to == "human", false, quiet)
        }
        Entry::Gave { from, to, task, title } => peer_row(&from, &provider_of(&from), format!("gives {to}"), Some(task), &title, false, false, quiet),
        Entry::Replied { member, body } => peer_row(&member, &provider_of(&member), String::new(), None, &body, false, false, quiet),
        Entry::Did { member, n, summary, error } => {
            let (text, failed) = match (summary, error) {
                (_, Some(e)) => (e, true),
                (Some(s), None) => (s, false),
                (None, None) => ("took a turn".to_string(), false),
            };
            // A relay's first turns are its stages; round 0 is otherwise everyone reading the repo.
            let tag = if run.flow == "relay" && (n as usize) < run.members.len() {
                format!("stage {}", n + 1)
            } else if n == 0 {
                "first look".to_string()
            } else {
                format!("round {n}")
            };
            peer_row(&member, &provider_of(&member), tag, None, &text, false, failed, quiet)
        }
    };

    let mut items: Vec<gpui::AnyElement> = vec![you_bubble(&run.goal, None)];
    for group in fold_work(chat_entries(run)) {
        match group {
            Group::Shown(entry) => items.push(row(entry, false)),
            Group::Work { first, entries } => {
                let key = format!("{}:{first}", run.id);
                let unfolded = open.contains(&key);
                items.push(work_toggle(&key, &entries, unfolded, cx));
                if unfolded {
                    let last = entries.len().saturating_sub(1);
                    let rows: Vec<_> = entries
                        .into_iter()
                        .enumerate()
                        .map(|(i, e)| div().when(i < last, |el| el.border_b_1().border_color(BORDER)).child(row(e, true)))
                        .collect();
                    items.push(div().rounded_xl().border_1().border_color(BORDER).bg(SURFACE).children(rows).into_any_element());
                }
            }
        }
    }

    if run.status == "running" {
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
                    Animation::new(Duration::from_millis(1100)).repeat().with_easing(ease_in_out).with_steps(4),
                    |el, delta| el.opacity(0.3 + 0.7 * delta),
                ))
                .child("the crew is working…")
                .into_any_element(),
        );
    }

    div().flex().flex_col().gap_1().children(items).into_any_element()
}

/// One line of the group chat.
pub enum Entry {
    /// You wrote it; `to` is one peer, or None when the whole crew got it.
    You { body: String, to: Option<String> },
    /// A peer wrote to a teammate, or to you ("human").
    Said { from: String, to: String, task: Option<i64>, body: String },
    /// A member handed a task to a teammate (`task add for`).
    Gave { from: String, to: String, task: i64, title: String },
    /// A peer's turn ended: what it reports having done, or why it failed.
    Did { member: String, n: i64, summary: Option<String>, error: Option<String> },
    /// What a peer said to people on its turn: its answer, shown as a message, not folded.
    Replied { member: String, body: String },
}

pub enum Group {
    /// Stays in view: yours, a question for you, a failure.
    Shown(Entry),
    /// A stretch of peers working and talking among themselves; `first` is
    /// the index of its first entry, which keys whether it is unfolded.
    Work { first: usize, entries: Vec<Entry> },
}

fn is_work(entry: &Entry) -> bool {
    match entry {
        Entry::You { .. } => false,
        Entry::Said { to, .. } => to != "human",
        Entry::Gave { .. } => true,
        Entry::Did { error, .. } => error.is_none(),
        Entry::Replied { .. } => false,
    }
}

/// Folds each run of consecutive work entries into one group.
pub fn fold_work(entries: Vec<Entry>) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for (i, entry) in entries.into_iter().enumerate() {
        if !is_work(&entry) {
            groups.push(Group::Shown(entry));
        } else if let Some(Group::Work { entries, .. }) = groups.last_mut() {
            entries.push(entry);
        } else {
            groups.push(Group::Work { first: i, entries: vec![entry] });
        }
    }
    groups
}

/// "claude, codex worked · 4 steps ›": click to unfold what they did.
fn work_toggle(key: &str, entries: &[Entry], unfolded: bool, cx: &mut Context<AppUi>) -> gpui::AnyElement {
    let mut names: Vec<&str> = Vec::new();
    for e in entries {
        let name = match e {
            Entry::Said { from, .. } | Entry::Gave { from, .. } => from.as_str(),
            Entry::Did { member, .. } | Entry::Replied { member, .. } => member.as_str(),
            Entry::You { .. } => continue,
        };
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let steps = if entries.len() == 1 { "1 step".to_string() } else { format!("{} steps", entries.len()) };
    let key = key.to_string();
    div()
        .id(gpui::SharedString::from(format!("work-{key}")))
        .flex()
        .items_center()
        .self_start()
        .gap_1p5()
        .my_1()
        .px_2p5()
        .py_1()
        .rounded_lg()
        .border_1()
        .border_color(if unfolded { BORDER2 } else { rgba(0x000000, 0.) })
        .cursor_pointer()
        .text_size(px(12.5))
        .text_color(if unfolded { TEXT } else { MUTED })
        .hover(|el| el.text_color(TEXT).bg(RAISED))
        .child(format!("{} worked · {steps}", names.join(", ")))
        .child(icon(if unfolded { "chevron-down" } else { "chevron-right" }, 13., MUTED))
        .on_click(cx.listener(move |this, _, _, cx| {
            this.toggle_work(&key);
            cx.notify();
        }))
        .into_any_element()
}

/// Messages and turns merged by time. A message you sent to everyone is
/// stored once per peer; the chat shows it once.
pub fn chat_entries(run: &RunDetail) -> Vec<Entry> {
    let mut timed: Vec<(String, Entry)> = Vec::new();
    let mut i = 0;
    while i < run.messages.len() {
        let m = &run.messages[i];
        if m.from == "you" {
            let mut j = i + 1;
            // Same text in the same second: one broadcast, stored once per peer.
            while j < run.messages.len()
                && run.messages[j].from == "you"
                && run.messages[j].body == m.body
                && run.messages[j].at.get(..19) == m.at.get(..19)
            {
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
    for t in &run.tasks {
        if let (true, Some(from), Some(to)) = (t.given, &t.author, &t.assignee) {
            timed.push((t.at.clone(), Entry::Gave { from: from.clone(), to: to.clone(), task: t.id, title: t.title.clone() }));
        }
    }
    for t in &run.turns {
        timed.push((
            t.at.clone(),
            Entry::Did { member: t.member.clone(), n: t.n, summary: t.summary.clone(), error: t.error.clone() },
        ));
        // Same instant, pushed after: the stable sort keeps the answer right after its folded step.
        if let Some(body) = t.reply.clone().filter(|r| !r.trim().is_empty()) {
            timed.push((t.at.clone(), Entry::Replied { member: t.member.clone(), body }));
        }
    }
    // ISO timestamps sort as text; the stable sort keeps same-instant order.
    timed.sort_by(|a, b| a.0.cmp(&b.0));
    timed.into_iter().map(|(_, e)| e).collect()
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
    quiet: bool,
) -> gpui::AnyElement {
    if quiet {
        return div()
            .flex()
            .items_start()
            .gap_2()
            .px_3()
            .py_2()
            .text_size(px(13.))
            .child(div().pt(px(2.)).child(avatar(name, provider, 14.)))
            .child(div().flex_shrink_0().text_color(MUTED).child(format!("{name} {tag}")))
            .when_some(task, |el, id| el.child(div().flex_shrink_0().text_color(ACCENT_SOFT).child(format!("#{id}"))))
            .child(div().flex_1().min_w_0().text_color(if failed { ERROR } else { TEXT }).child(body.to_string()))
            .into_any_element();
    }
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
pub fn split_mention(text: &str, members: &[String]) -> (String, String) {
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
            turns: vec![Turn { member: "b".into(), n: 1, summary: Some("wrote it".into()), reply: None, error: None, at: "2026-01-01T00:00:03Z".into() }],
            ..RunDetail::default()
        };
        let e = chat_entries(&run);
        assert_eq!(e.len(), 3);
        assert!(matches!(&e[0], Entry::You { to: None, .. }));
        assert!(matches!(&e[1], Entry::Did { member, .. } if member == "b"));
        assert!(matches!(&e[2], Entry::Said { from, .. } if from == "a"));
    }

    #[test]
    fn peer_work_folds_but_questions_and_failures_stay() {
        let did = |m: &str, error: Option<&str>| Entry::Did { member: m.into(), n: 1, summary: None, error: error.map(Into::into) };
        let said = |to: &str| Entry::Said { from: "a".into(), to: to.into(), task: None, body: "x".into() };
        let groups = fold_work(vec![did("a", None), said("b"), said("human"), did("b", None), did("b", Some("crashed"))]);
        let shape: Vec<String> = groups
            .iter()
            .map(|g| match g {
                Group::Work { first, entries } => format!("work@{first}x{}", entries.len()),
                Group::Shown(_) => "shown".into(),
            })
            .collect();
        assert_eq!(shape, ["work@0x2", "shown", "work@3x1", "shown"]);
    }

    #[test]
    fn a_task_handed_to_a_teammate_shows_in_the_chat() {
        use crate::state::Task;
        let task = |author: &str, assignee: &str| Task {
            id: 1,
            title: "write the guard".into(),
            result: None,
            assignee: Some(assignee.into()),
            status: "open".into(),
            author: Some(author.into()),
            given: author != assignee,
            at: "2026-01-01T00:00:01Z".into(),
            waits_for: None,
        };
        // A task claude wrote unowned and agy claimed: author and assignee differ, but nobody handed it over.
        let claimed = Task { given: false, ..task("claude", "agy") };
        let run = RunDetail { tasks: vec![task("claude", "agy"), task("agy", "agy"), claimed], ..RunDetail::default() };
        let e = chat_entries(&run);
        assert_eq!(e.len(), 1, "a kept or claimed task is not a handoff");
        assert!(matches!(&e[0], Entry::Gave { from, to, .. } if from == "claude" && to == "agy"));
    }

    #[test]
    fn a_peers_answer_shows_as_a_message_after_its_folded_step() {
        let run = RunDetail {
            members: vec!["a".into()],
            turns: vec![Turn { member: "a".into(), n: 0, summary: Some("a greeting".into()), reply: Some("hola, ¿qué tal?".into()), error: None, at: "2026-01-01T00:00:03Z".into() }],
            ..RunDetail::default()
        };
        let groups = fold_work(chat_entries(&run));
        assert!(matches!(&groups[0], Group::Work { entries, .. } if entries.len() == 1));
        assert!(matches!(&groups[1], Group::Shown(Entry::Replied { body, .. }) if body == "hola, ¿qué tal?"));
    }
}
