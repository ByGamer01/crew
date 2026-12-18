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
    /// Loads the user's own CLI setup (MCP servers, hooks, plugins); crew.json's `mcp`/`userSettings` set to false turn it off.
    pub personal: bool,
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
    /// The open task this one waits for (`task add after #N`): nobody works it until that closes.
    pub waits_for: Option<i64>,
}

impl Task {
    /// Taken off the board as a duplicate or obsolete (`task drop`): closed, but not work done.
    pub fn dropped(&self) -> bool {
        self.status == "done" && self.result.as_deref().is_some_and(|r| r.starts_with("dropped by "))
    }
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
    /// What the member said to people this turn, before its crew block.
    pub reply: Option<String>,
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
    /// When the run ended, as HH:MM in the user's own time zone (empty while it runs).
    pub ended_at: String,
    pub members: Vec<String>,
    pub tasks: Vec<Task>,
    pub messages: Vec<Message>,
    pub turns: Vec<Turn>,
    /// (member, branch) when peers work in their own worktrees.
    pub worktrees: Vec<(String, String)>,
    /// How the project's check ended the last time crew ran it; None if it never ran.
    pub check_passed: Option<bool>,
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
    /// The stop was requested and the active run is winding down.
    pub stopping: bool,
    /// Why the last run started from the window failed.
    pub error: Option<String>,
    /// Why crew.json cannot be read; None when it reads or does not exist yet.
    pub config_error: Option<String>,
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
                personal: field(m, "mcp").as_bool() != Some(false) && field(m, "userSettings").as_bool() != Some(false),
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
        stopping: field(field(v, "active"), "stopping").as_bool().unwrap_or(false),
        error: opt_text(v, "error"),
        config_error: opt_text(v, "configError"),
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
    let mut detail = parse_run_fields(run);
    // A task only waits while the one it names is still open.
    let open: Vec<i64> = detail.tasks.iter().filter(|t| t.status != "done").map(|t| t.id).collect();
    for t in &mut detail.tasks {
        t.waits_for = t.waits_for.filter(|id| t.status != "done" && open.contains(id));
    }
    detail
}

fn parse_run_fields(run: &Value) -> RunDetail {
    RunDetail {
        id: text(run, "id"),
        goal: text(run, "goal"),
        status: text(run, "status"),
        mode: text(run, "mode"),
        flow: text(run, "flow"),
        lead: text(run, "lead"),
        check_passed: field(run, "check_passed").as_i64().map(|n| n == 1),
        ended_at: text(run, "ended_local"),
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
                waits_for: field(t, "after").as_i64(),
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
                reply: opt_text(t, "reply"),
                error: opt_text(t, "error"),
                at: text(t, "ended_at"),
            })
            .collect(),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_broken_crew_json_reaches_the_window() {
        let state = parse_state(&serde_json::json!({ "config": null, "configError": "crew.json: Unexpected token" }));
        assert!(state.members.is_empty());
        assert_eq!(state.config_error.as_deref(), Some("crew.json: Unexpected token"));
        assert_eq!(parse_state(&serde_json::json!({ "configError": null })).config_error, None);
    }

    #[test]
    fn a_run_says_how_its_check_ended() {
        let run = |v: Value| parse_run(&v).check_passed;
        assert_eq!(run(serde_json::json!({ "check_passed": 1 })), Some(true));
        assert_eq!(run(serde_json::json!({ "check_passed": 0 })), Some(false));
        assert_eq!(run(serde_json::json!({ "check_passed": null })), None);
    }

    #[test]
    fn a_dropped_task_is_told_apart_from_done_work() {
        let v = serde_json::json!({ "tasks": [
            { "id": 1, "status": "done", "result": "dropped by agy: duplicate of #2" },
            { "id": 2, "status": "done", "result": "added multiply" },
        ]});
        let dropped: Vec<bool> = parse_run(&v).tasks.iter().map(Task::dropped).collect();
        assert_eq!(dropped, vec![true, false]);
    }

    #[test]
    fn a_task_waits_only_while_the_one_it_names_is_open() {
        let tasks = |first: &str| {
            let v = serde_json::json!({ "tasks": [
                { "id": 3, "status": first },
                { "id": 4, "status": "open", "after": 3 },
                { "id": 5, "status": "done", "after": 3 },
            ]});
            parse_run(&v).tasks.iter().map(|t| t.waits_for).collect::<Vec<_>>()
        };
        assert_eq!(tasks("open"), vec![None, Some(3), None]);
        assert_eq!(tasks("done"), vec![None, None, None]);
    }

    #[test]
    fn a_stop_request_reads_as_stopping() {
        let s = parse_state(&serde_json::json!({ "active": { "goal": "x", "stopping": true } }));
        assert!(s.active && s.stopping);
        let s = parse_state(&serde_json::json!({ "active": { "goal": "x", "stopping": false } }));
        assert!(s.active && !s.stopping);
        let s = parse_state(&serde_json::json!({ "active": null }));
        assert!(!s.active && !s.stopping);
    }
}
