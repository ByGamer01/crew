//! The group chat: messages and turns merged into one thread, and @mentions.

use crate::state::{Member, RunDetail};
#[cfg(test)]
use crate::state::{Message, Turn};
use crate::theme::*;
use gpui::prelude::*;
use gpui::{div, ease_in_out, px, Animation, AnimationExt};
use std::time::Duration;

/// The group chat: your goal and messages on the right, and every peer on the
/// left under its own name and icon: what it did each round and what it told a
/// teammate (or you). One stream, in the order it happened.
pub fn timeline(run: &RunDetail, members: &[Member]) -> gpui::AnyElement {
    let provider_of = |name: &str| members.iter().find(|m| m.name == name).map(|m| m.provider.clone()).unwrap_or_default();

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
                // Round 0 is everyone reading the repo before the board exists.
                let tag = if n == 0 { "first look".to_string() } else { format!("round {n}") };
                peer_row(&member, &provider_of(&member), tag, None, &text, false, failed)
            }
        });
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
    /// A peer's turn ended: what it reports having done, or why it failed.
    Did { member: String, n: i64, summary: Option<String>, error: Option<String> },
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
