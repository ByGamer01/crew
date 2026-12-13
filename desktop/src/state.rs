//! What the window shows, parsed from the server's JSON (`/api/state`, `/api/providers`).

use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Default)]
pub struct Member {
    pub name: String,
    pub provider: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub full_access: bool,
}

#[derive(Clone, Default)]
pub struct RunBrief {
    pub id: String,
    pub goal: String,
    pub status: String,
    pub started_at: String,
}

#[derive(Clone, Default)]
pub struct Task {
    pub id: i64,
    pub title: String,
    pub result: Option<String>,
    pub assignee: Option<String>,
    pub status: String,
    /// Who wrote it; differs from the assignee when it was handed to a teammate.
    pub author: Option<String>,
    /// Handed to the assignee by its author (`task add for`), not claimed.
    pub given: bool,
    pub at: String,
}

#[derive(Clone, Default)]
pub struct Message {
    pub from: String,
    pub to: String,
    pub task_id: Option<i64>,
    pub body: String,
    /// Full ISO timestamp: the chat interleaves messages and turns by it.
    pub at: String,
}

/// One member's call in one round, with what it said it did.
#[derive(Clone, Default)]
pub struct Turn {
    pub member: String,
    pub n: i64,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub at: String,
}

#[derive(Clone, Default)]
pub struct Diff {
    pub stat: String,
    pub untracked: String,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Clone, Default)]
pub struct RunDetail {
    pub id: String,
    pub goal: String,
    pub status: String,
    pub mode: String,
    /// "peers", "lead" or "relay"; `lead` names the lead of a lead run.
    pub flow: String,
    pub lead: String,
    pub ended_at: String,
    pub members: Vec<String>,
    pub tasks: Vec<Task>,
    pub messages: Vec<Message>,
    pub turns: Vec<Turn>,
    /// None when no call reported a price.
    pub cost_usd: Option<f64>,
    /// (member, branch) when peers work in their own worktrees.
    pub worktrees: Vec<(String, String)>,
}

impl RunDetail {
    /// How the project's check ended the last time crew ran it, read from its mail.
    // shortcut: reads the last check message only; with worktrees one round can send several, upgrade by storing the outcome per run.
    pub fn check_passed(&self) -> Option<bool> {
        let last = self.messages.iter().rev().find(|m| m.from == "check")?;
        Some(last.body.contains("` passed after"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_check_message_decides() {
        let msg = |body: &str| Message { from: "check".into(), body: body.into(), ..Message::default() };
        let mut run = RunDetail::default();
        assert_eq!(run.check_passed(), None);
        run.messages = vec![msg("`npm test` failed after #1 was closed, so it is open again"), msg("`npm test` passed after #1 was closed.")];
        assert_eq!(run.check_passed(), Some(true));
        run.messages.push(msg("`npm test` still fails after #1 was closed 3 times"));
        assert_eq!(run.check_passed(), Some(false));
    }
}

/// A provider CLI signing in: its output so far, and whether it still waits for input.
#[derive(Clone, Default)]
pub struct Login {
    pub provider: String,
    pub status: String,
    pub output: String,
}

#[derive(Clone, Default)]
pub struct State {
    pub repo: String,
    pub branch: Option<String>,
    pub members: Vec<Member>,
    /// The command crew runs after rounds that close tasks (crew.json `check`).
    pub check: Option<String>,
    /// Effort levels per provider id, cheapest first.
    pub efforts: HashMap<String, Vec<String>>,
    pub runs: Vec<RunBrief>,
    /// The server is running a run it started.
    pub active: bool,
    /// Why the last run started from the window failed.
    pub error: Option<String>,
    pub run: Option<RunDetail>,
    pub diff: Option<Diff>,
    pub login: Option<Login>,
    pub offline: bool,
}

/// What a provider CLI says about its own session (`/api/providers`).
#[derive(Clone, Default)]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub installed: bool,
    /// How to install it, when it is missing.
    pub install: Option<String>,
    pub can_sign_in: bool,
    pub can_sign_out: bool,
    /// Its sign-in opens a terminal window instead of running inside the app.
    pub terminal: bool,
    /// The user's own, from ~/.crew/providers.json.
    pub user: bool,
    /// None when the CLI cannot tell.
    pub signed_in: Option<bool>,
    pub account: Option<String>,
    pub plan: Option<String>,
    pub note: Option<String>,
}

fn field<'a>(v: &'a Value, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    v.get(k).unwrap_or(&NULL)
}

fn text(v: &Value, k: &str) -> String {
    field(v, k).as_str().unwrap_or("").to_string()
}

fn opt_text(v: &Value, k: &str) -> Option<String> {
    field(v, k).as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn array<'a>(v: &'a Value, k: &str) -> impl Iterator<Item = &'a Value> {
    field(v, k).as_array().into_iter().flatten()
}

pub fn parse_state(v: &Value) -> State {
    State {
        repo: text(v, "repo"),
        branch: opt_text(v, "branch"),
        members: array(field(v, "config"), "members")
            .map(|m| Member {
                name: text(m, "name"),
                provider: text(m, "provider"),
                model: opt_text(m, "model"),
                effort: opt_text(m, "effort"),
                full_access: text(m, "permission") == "full",
            })
            .collect(),
        check: opt_text(field(v, "config"), "check"),
        efforts: field(v, "efforts")
            .as_object()
            .map(|o| {
                o.iter()
                    .map(|(id, levels)| {
                        let levels = levels.as_array().into_iter().flatten();
                        (id.clone(), levels.filter_map(|l| l.as_str().map(str::to_string)).collect())
                    })
                    .collect()
            })
            .unwrap_or_default(),
        runs: array(v, "runs")
            .map(|r| RunBrief {
                id: text(r, "id"),
                goal: text(r, "goal"),
                status: text(r, "status"),
                started_at: text(r, "started_at"),
            })
            .collect(),
        active: field(v, "active").is_object(),
        error: opt_text(v, "error"),
        run: field(v, "run").is_object().then(|| parse_run(field(v, "run"))),
        diff: field(v, "diff").is_object().then(|| {
            let d = field(v, "diff");
            Diff {
                stat: text(d, "stat"),
                untracked: text(d, "untracked"),
                patch: text(d, "patch"),
                truncated: field(d, "truncated").as_bool().unwrap_or(false),
            }
        }),
        login: opt_text(field(v, "login"), "provider").map(|provider| Login {
            provider,
            status: text(field(v, "login"), "status"),
            output: text(field(v, "login"), "output"),
        }),
        offline: false,
    }
}

fn parse_run(run: &Value) -> RunDetail {
    RunDetail {
        id: text(run, "id"),
        goal: text(run, "goal"),
        status: text(run, "status"),
        mode: text(run, "mode"),
        flow: text(run, "flow"),
        lead: text(run, "lead"),
        ended_at: text(run, "ended_at"),
        members: array(run, "members").map(|m| text(m, "name")).collect(),
        tasks: array(run, "tasks")
            .map(|t| Task {
                id: field(t, "id").as_i64().unwrap_or(0),
                title: text(t, "title"),
                result: opt_text(t, "result"),
                assignee: opt_text(t, "assignee"),
                status: text(t, "status"),
                author: opt_text(t, "author"),
                given: field(t, "given").as_i64() == Some(1),
                at: text(t, "created_at"),
            })
            .collect(),
        messages: array(run, "messages")
            .map(|m| Message {
                from: text(m, "from_name"),
                to: text(m, "to_name"),
                task_id: field(m, "task_id").as_i64(),
                body: text(m, "body"),
                at: text(m, "created_at"),
            })
            .collect(),
        turns: array(run, "turns")
            .map(|t| Turn {
                member: text(t, "member"),
                n: field(t, "n").as_i64().unwrap_or(0),
                summary: opt_text(t, "summary"),
                error: opt_text(t, "error"),
                at: text(t, "ended_at"),
            })
            .collect(),
        cost_usd: field(field(run, "spend"), "costUsd").as_f64(),
        worktrees: array(run, "worktrees").map(|w| (text(w, "member"), text(w, "branch"))).collect(),
    }
}

pub fn parse_providers(v: &Value) -> Vec<Provider> {
    array(v, "providers")
        .map(|p| Provider {
            id: text(p, "id"),
            label: text(p, "label"),
            installed: field(p, "installed").as_bool().unwrap_or(false),
            install: opt_text(p, "install"),
            can_sign_in: field(p, "login").as_bool().unwrap_or(false),
            can_sign_out: field(p, "logout").as_bool().unwrap_or(false),
            terminal: field(p, "terminal").as_bool().unwrap_or(false),
            user: field(p, "user").as_bool().unwrap_or(false),
            signed_in: field(p, "signedIn").as_bool(),
            account: opt_text(p, "account"),
            plan: opt_text(p, "plan"),
            note: opt_text(p, "note"),
        })
        .collect()
}
