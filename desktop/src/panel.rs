//! The side panel: the run's board and the working-tree diff.

use crate::state::{Diff, RunDetail, Task};
use crate::theme::*;
use gpui::prelude::*;
use gpui::{div, px, rgb};

fn note(text: impl Into<gpui::SharedString>) -> gpui::Div {
    div().py_2().text_size(px(12.)).text_color(MUTED).child(text.into())
}

/// The run's tasks: unclaimed, waiting, in progress, done, dropped. Empty sections are left out.
pub fn board(run: &RunDetail) -> gpui::AnyElement {
    if run.tasks.is_empty() {
        return note("no tasks on the board yet").into_any_element();
    }
    let open = |t: &&Task| t.status != "done" && t.waits_for.is_none();
    let sections: [(&str, Vec<&Task>); 5] = [
        ("Unclaimed", run.tasks.iter().filter(open).filter(|t| t.assignee.is_none()).collect()),
        ("Waiting", run.tasks.iter().filter(|t| t.waits_for.is_some()).collect()),
        ("In progress", run.tasks.iter().filter(open).filter(|t| t.assignee.is_some()).collect()),
        ("Done", run.tasks.iter().filter(|t| t.status == "done" && !t.dropped()).collect()),
        ("Dropped", run.tasks.iter().filter(|t| t.dropped()).collect()),
    ];
    div()
        .flex()
        .flex_col()
        .gap_4()
        .children(sections.into_iter().filter(|(_, tasks)| !tasks.is_empty()).map(|(title, tasks)| {
            div()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .text_size(px(11.))
                        .text_color(MUTED)
                        .child(title)
                        .child(div().text_color(rgba(0xffffff, 0.3)).child(tasks.len().to_string())),
                )
                .children(tasks.into_iter().map(card))
        }))
        .into_any_element()
}

fn card(task: &Task) -> gpui::AnyElement {
    let owner = task.assignee.clone().unwrap_or_else(|| "nobody".into());
    let working = task.assignee.is_some() && task.status != "done" && task.waits_for.is_none();
    div()
        .flex()
        .flex_col()
        .gap_2()
        .p_3()
        .bg(SURFACE)
        .border_1()
        .border_color(if working { member_color(&owner) } else { BORDER })
        .rounded_xl()
        .when(task.status == "done", |el| el.opacity(0.65))
        .child(
            div()
                .flex()
                .justify_between()
                .text_size(px(11.))
                .child(div().text_color(ACCENT_SOFT).child(format!("#{}", task.id)))
                .child(div().text_color(MUTED).child(owner)),
        )
        .child(div().text_size(px(12.5)).text_color(TEXT).child(task.title.clone()))
        .when_some(task.waits_for, |el, id| el.child(div().text_size(px(11.5)).text_color(MUTED).child(format!("waits for #{id}"))))
        .when_some(task.result.clone(), |el, result| el.child(div().text_size(px(11.5)).text_color(MUTED).child(result)))
        .into_any_element()
}

/// The working-tree diff, coloured per line, with the peers' branches above it.
pub fn changes(diff: Option<&Diff>, worktrees: &[(String, String)]) -> gpui::AnyElement {
    let mut content: Vec<gpui::AnyElement> = Vec::new();
    if !worktrees.is_empty() {
        let list = worktrees.iter().map(|(m, b)| format!("{m} → {b}")).collect::<Vec<_>>().join(" · ");
        content.push(note(format!("each peer works on its own branch: {list}; `crew land` merges them")).into_any_element());
    }
    let Some(d) = diff else {
        content.push(note("not a git repository").into_any_element());
        return div().flex().flex_col().children(content).into_any_element();
    };

    let untracked = (!d.untracked.is_empty()).then(|| format!("untracked:\n{}", d.untracked));
    let body = [Some(d.stat.clone()), untracked, Some(d.patch.clone())]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if body.is_empty() {
        content.push(note("nothing changed in the working tree").into_any_element());
    }
    for line in body.lines() {
        let color = match line.chars().next() {
            Some('+') => GOOD,
            Some('-') => ERROR,
            Some('@') => ACCENT_SOFT,
            _ if line.starts_with("untracked:") || line.contains('|') => MUTED,
            _ => rgb(0xb9b9b9),
        };
        content.push(
            div().text_size(px(11.)).font_family("monospace").text_color(color).child(line.to_string()).into_any_element(),
        );
    }
    if d.truncated {
        content.push(note("diff truncated").into_any_element());
    }
    div().id("diff").flex().flex_col().overflow_x_scroll().children(content).into_any_element()
}
