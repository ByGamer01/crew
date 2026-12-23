import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Usage } from './providers.ts';

export type MemberRow = {
  name: string;
  provider: string;
  model: string | null;
  role: string | null;
  /** The effort this run used for the member, so a continued run keeps it. */
  effort?: string | null;
};

/**
 * What the peers are asked to do: `plan` analyses and debates (nobody claims,
 * nobody edits), `work` claims and executes. The human switches freely; the
 * next round picks the new mode up in the same peer conversations.
 */
export type RunMode = 'plan' | 'work';

/**
 * How the crew organises itself. `peers`: equals, nobody assigns. `lead`: one
 * member plans, hands the work out and reviews what comes back. `relay`: the
 * members take turns in order, each handing over to the next.
 */
export type Flow = 'peers' | 'lead' | 'relay';

/** How a run is or ended: still going, finished, failed, or stopped by the human. */
export type RunStatus = 'running' | 'done' | 'failed' | 'stopped';

export type TaskRow = {
  id: number;
  title: string;
  assignee: string | null;
  status: 'open' | 'done';
  result: string | null;
  /** Who wrote it on the board; told when someone else closes it. */
  author: string | null;
  /** Only `listTasks` reads it: the window places a handed-out task in the chat by it. */
  created_at?: string;
  /** 1 when its author handed it to someone else (`task add for`), not when it was claimed. */
  given?: number;
  /** The task this one waits for: nobody works it, claims it or is woken for it until that one closes. */
  after?: number | null;
};

export type MessageRow = {
  id: number;
  from_name: string;
  to_name: string;
  task_id: number | null;
  body: string;
  read: number;
  created_at: string;
};

const SCHEMA_VERSION = 11;

const DROPPED = 'dropped by ';

/** A task taken off the board with `task drop`: closed, but not work done. */
export const isDropped = (t: Pick<TaskRow, 'status' | 'result'>) => t.status === 'done' && (t.result?.startsWith(DROPPED) ?? false);

/** How the board names a task's state: done, dropped, or its owner, and what it waits for. */
export const taskLabel = (t: TaskRow, tasks: TaskRow[]) => {
  if (t.status === 'done') return isDropped(t) ? 'dropped' : 'done';
  const owner = t.assignee ? `claimed by ${t.assignee}` : 'unclaimed';
  const blocker = blockerOf(t, tasks);
  return blocker ? `${owner}, waits for #${blocker}` : owner;
};

/** The open task `t` waits for, found in `tasks`, or null when it can be worked. */
export const blockerOf = (t: TaskRow, tasks: TaskRow[]) =>
  t.status === 'open' && t.after ? (tasks.find((b) => b.id === t.after && b.status === 'open')?.id ?? null) : null;

/** Columns added after version 4, with defaults, so older databases keep their history. */
const ADDED_COLUMNS: Array<[table: string, column: string, ddl: string]> = [
  ['runs', 'mode', "mode text not null default 'work'"],
  ['runs', 'flow', "flow text not null default 'peers'"],
  ['runs', 'lead', 'lead text'],
  ['runs', 'check_passed', 'check_passed integer'],
  ['tasks', 'author', 'author text'],
  ['members', 'session', 'session text'],
  ['members', 'effort', 'effort text'],
  ['tasks', 'given', 'given integer not null default 0'],
  ['tasks', 'after', 'after integer'],
  ['tasks', 'n', 'n integer'],
  ['turns', 'reply', 'reply text'],
];

const SCHEMA = `
create table if not exists runs (
  id text primary key,
  goal text not null,
  status text not null default 'running',
  started_at text not null,
  ended_at text,
  report text,
  mode text not null default 'work',
  flow text not null default 'peers',
  lead text,
  check_passed integer
);
create table if not exists members (
  run_id text not null,
  name text not null,
  provider text not null,
  model text,
  role text,
  turns integer not null default 0,
  session text,
  effort text,
  primary key (run_id, name)
);
create table if not exists tasks (
  id integer primary key autoincrement,
  run_id text not null,
  title text not null,
  assignee text,
  status text not null default 'open',
  result text,
  author text,
  given integer not null default 0,
  after integer,
  -- The number agents and people see: counted per run, so every chat starts at #1.
  n integer,
  created_at text not null
);
create table if not exists messages (
  id integer primary key autoincrement,
  run_id text not null,
  from_name text not null,
  to_name text not null,
  task_id integer,
  body text not null,
  read integer not null default 0,
  created_at text not null
);
create table if not exists worktrees (
  run_id text not null,
  member text not null,
  path text not null,
  branch text not null,
  base text not null,
  primary key (run_id, member)
);
create table if not exists usage (
  id integer primary key autoincrement,
  run_id text not null,
  member text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read integer not null default 0,
  cache_write integer not null default 0,
  cost_usd real,
  created_at text not null
);
create table if not exists turns (
  id integer primary key autoincrement,
  run_id text not null,
  member text not null,
  n integer not null,
  exit_code integer,
  error text,
  summary text,
  reply text,
  started_at text not null,
  ended_at text not null
);
`;

export type RunRow = {
  id: string;
  goal: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  report: string | null;
  mode: RunMode;
  flow: Flow;
  lead: string | null;
  /** 1 or 0: how the project's check ended the last time crew ran it; null if it never ran. */
  check_passed: number | null;
};

export type UsageTotals = {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** null when no call in the run was priced. */
  costUsd: number | null;
};

const now = () => new Date().toISOString();

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
      // The folder holds prompts, replies and local paths: it ignores itself, so
      // no `git add -A` (yours or an agent's) commits it, whatever .gitignore says.
      const ignore = join(dirname(path), '.gitignore');
      if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
    }
    // The run, the window's poll, `crew say` and `crew mcp` share this file.
    this.db = new DatabaseSync(path, { timeout: 5000 });

    const hasTasks = this.db
      .prepare("select name from sqlite_master where type = 'table' and name = 'tasks'")
      .get();
    const version = (this.db.prepare('pragma user_version').get() as { user_version?: number })?.user_version ?? 0;
    if (version === SCHEMA_VERSION) return;
    if (hasTasks) {
      if (version < 2) {
        this.db.close();
        throw new Error(
          `.crew/crew.db was written by crew 0.1 (leader and employees). Delete .crew/crew.db and run the team again.`,
        );
      }
      if (version < SCHEMA_VERSION) {
        for (const [table, column, ddl] of ADDED_COLUMNS) {
          const columns = this.db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
          if (!columns.some((c) => c.name === column)) this.db.exec(`alter table ${table} add column ${ddl}`);
        }
        // Tasks from before per-run numbers keep the number they were shown with.
        this.db.exec('update tasks set n = id where n is null');
      }
    }

    this.db.exec(SCHEMA);
    this.db.exec('create unique index if not exists tasks_run_n on tasks(run_id, n)');
    this.db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
  }

  close() {
    this.db.close();
  }

  createRun(id: string, goal: string, mode: RunMode = 'work', flow: Flow = 'peers', lead: string | null = null) {
    this.db
      .prepare('insert into runs(id, goal, started_at, mode, flow, lead) values (?, ?, ?, ?, ?, ?)')
      .run(id, goal, now(), mode, flow, lead);
  }

  /** A finished run taken up again: the same thread, board and sessions. */
  reopenRun(id: string) {
    this.db.prepare("update runs set status = 'running', ended_at = null where id = ?").run(id);
  }

  saveSession(runId: string, name: string, session: string) {
    this.db.prepare('update members set session = ? where run_id = ? and name = ?').run(session, runId, name);
  }

  setCheck(id: string, passed: boolean) {
    this.db.prepare('update runs set check_passed = ? where id = ?').run(passed ? 1 : 0, id);
  }

  setRunMode(id: string, mode: RunMode) {
    this.db.prepare('update runs set mode = ? where id = ?').run(mode, id);
  }

  finishRun(id: string, status: 'done' | 'failed' | 'stopped', report?: string) {
    this.db
      // A continued run that crashes keeps the report its last pass wrote.
      .prepare('update runs set status = ?, ended_at = ?, report = coalesce(?, report) where id = ?')
      .run(status, now(), report ?? null, id);
  }

  getRun(id: string) {
    return this.db.prepare('select * from runs where id = ?').get(id) as RunRow | undefined;
  }

  listRuns(limit = 30) {
    return this.db
      .prepare('select id, goal, status, started_at, ended_at, mode, flow, lead from runs order by started_at desc limit ?')
      .all(limit) as Array<{
        id: string;
        goal: string;
        status: RunStatus;
        started_at: string;
        ended_at: string | null;
        mode: RunMode;
        flow: Flow;
        lead: string | null;
      }>;
  }

  latestRun() {
    return this.db.prepare('select * from runs order by started_at desc limit 1').get() as RunRow | undefined;
  }

  addMember(runId: string, m: MemberRow) {
    this.db
      .prepare('insert or replace into members(run_id, name, provider, model, role, effort) values (?, ?, ?, ?, ?, ?)')
      .run(runId, m.name, m.provider, m.model, m.role, m.effort ?? null);
  }

  listMembers(runId: string) {
    return this.db.prepare('select * from members where run_id = ? order by rowid').all(runId) as Array<
      MemberRow & { turns: number; session: string | null }
    >;
  }

  bumpTurns(runId: string, name: string) {
    this.db.prepare('update members set turns = turns + 1 where run_id = ? and name = ?').run(runId, name);
  }

  /** Returns the task's number in its run, which is the id agents and people use. */
  addTask(runId: string, title: string, assignee: string | null, author: string | null = null, given = false, after: number | null = null) {
    const row = this.db
      .prepare(
        'insert into tasks(run_id, n, title, assignee, author, given, after, created_at) values (?, (select coalesce(max(n), 0) + 1 from tasks where run_id = ?), ?, ?, ?, ?, ?, ?) returning n',
      )
      .get(runId, runId, title, assignee, author, given ? 1 : 0, after, now()) as { n: number };
    return row.n;
  }

  /** The id the next task in this run will get. */
  nextTaskId(runId: string): number {
    const row = this.db.prepare('select coalesce(max(n), 0) + 1 as next from tasks where run_id = ?').get(runId) as { next: number };
    return row.next;
  }

  listTasks(runId: string) {
    return this.db
      .prepare('select n as id, title, assignee, status, result, author, given, after, created_at from tasks where run_id = ? order by n')
      .all(runId) as TaskRow[];
  }

  openTasksFor(runId: string, assignee: string) {
    return this.db
      .prepare(
        "select n as id, title, assignee, status, result, author from tasks where run_id = ? and assignee = ? and status = 'open' and not exists (select 1 from tasks dep where dep.run_id = tasks.run_id and dep.n = tasks.after and dep.status = 'open') order by n",
      )
      .all(runId, assignee) as TaskRow[];
  }

  unclaimedTasks(runId: string) {
    return this.db
      .prepare("select n as id, title, assignee, status, result, author from tasks where run_id = ? and assignee is null and status = 'open' and not exists (select 1 from tasks dep where dep.run_id = tasks.run_id and dep.n = tasks.after and dep.status = 'open') order by n")
      .all(runId) as TaskRow[];
  }

  /** First writer wins; claiming your own task again is a no-op that succeeds. */
  claimTask(runId: string, id: number, assignee: string) {
    const task = this.getTask(runId, id);
    if (!task || task.status !== 'open' || this.waitsFor(runId, id) !== null) return false;
    if (task.assignee) return task.assignee === assignee;
    const info = this.db
      .prepare("update tasks set assignee = ? where run_id = ? and n = ? and assignee is null and status = 'open'")
      .run(assignee, runId, id);
    return Number(info.changes) > 0;
  }

  /** Only the owner closes a task; an unowned task can be closed by anyone. */
  completeTask(runId: string, id: number, result: string, by: string) {
    const info = this.db
      .prepare(
        "update tasks set status = 'done', result = ? where run_id = ? and n = ? and status = 'open' and (assignee is null or assignee = ?)",
      )
      .run(result, runId, id, by);
    return Number(info.changes) > 0;
  }

  /** Takes a duplicate or obsolete task off the board: its author, its owner, or anyone when unowned. */
  dropTask(runId: string, id: number, reason: string, by: string) {
    const info = this.db
      .prepare("update tasks set status = 'done', result = ? where run_id = ? and n = ? and status = 'open' and (assignee is null or assignee = ? or author = ?)")
      .run(`${DROPPED}${by}${reason ? `: ${reason}` : ''}`, runId, id, by, by);
    return Number(info.changes) > 0;
  }

  /** Puts a closed task back on its closer's list, e.g. after the check failed. */
  reopenTask(runId: string, id: number, assignee: string) {
    this.db.prepare("update tasks set status = 'open', result = null, assignee = ? where run_id = ? and n = ?").run(assignee, runId, id);
  }

  /** Takes everything a member has open off its hands, waiting tasks included, so someone else can claim it. */
  releaseTasks(runId: string, assignee: string) {
    return this.db
      .prepare("update tasks set assignee = null, given = 0 where run_id = ? and assignee = ? and status = 'open' returning n as id, title")
      .all(runId, assignee) as Array<Pick<TaskRow, 'id' | 'title'>>;
  }

  /** The open task this one waits for, or null when it can be worked. */
  waitsFor(runId: string, id: number): number | null {
    const row = this.db
      .prepare("select dep.n as id from tasks t join tasks dep on dep.run_id = t.run_id and dep.n = t.after where t.run_id = ? and t.n = ? and dep.status = 'open'")
      .get(runId, id) as { id: number } | undefined;
    return row?.id ?? null;
  }

  getTask(runId: string, id: number) {
    return this.db.prepare('select n as id, title, assignee, status, result, author from tasks where run_id = ? and n = ?').get(runId, id) as
      | TaskRow
      | undefined;
  }

  /** Messages a peer addressed to the human running the crew. */
  questionsForHuman(runId: string) {
    return this.db
      .prepare("select id, from_name, to_name, task_id, body, read, created_at from messages where run_id = ? and to_name = 'human' order by id")
      .all(runId) as MessageRow[];
  }

  /** One message from you, stored once per reader under one timestamp, so the chat shows it once. */
  say(runId: string, to: string[], body: string) {
    const at = now();
    for (const name of to) this.send(runId, 'you', name, body, null, at);
  }

  send(runId: string, from: string, to: string, body: string, taskId: number | null = null, at = now()) {
    const info = this.db
      .prepare('insert into messages(run_id, from_name, to_name, task_id, body, created_at) values (?, ?, ?, ?, ?, ?)')
      .run(runId, from, to, taskId, body, at);
    return Number(info.lastInsertRowid);
  }

  unreadFor(runId: string, name: string) {
    return this.db
      .prepare(
        'select id, from_name, to_name, task_id, body, read, created_at from messages where run_id = ? and to_name = ? and read = 0 order by id',
      )
      .all(runId, name) as MessageRow[];
  }

  markRead(ids: number[]) {
    const stmt = this.db.prepare('update messages set read = 1 where id = ?');
    for (const id of ids) stmt.run(id);
  }

  messages(runId: string, limit = 500) {
    return this.db
      .prepare(
        'select * from (select id, from_name, to_name, task_id, body, read, created_at from messages where run_id = ? order by id desc limit ?) order by id',
      )
      .all(runId, limit) as MessageRow[];
  }

  recordTurn(
    runId: string,
    member: string,
    n: number,
    exitCode: number | null,
    error: string | null,
    startedAt: string,
    summary: string | null = null,
    /** What the member said to people, before its crew block; the chat shows it. */
    reply: string | null = null,
  ) {
    this.db
      .prepare('insert into turns(run_id, member, n, exit_code, error, summary, reply, started_at, ended_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(runId, member, n, exitCode, error, summary, reply, startedAt, now());
  }

  /** The last thing each member said it did, for the "what the others did" recap. */
  lastSummaries(runId: string) {
    const rows = this.db
      .prepare(
        "select member, summary from turns where run_id = ? and summary is not null and summary <> '' order by id desc",
      )
      .all(runId) as Array<{ member: string; summary: string }>;
    const seen = new Map<string, string>();
    for (const row of rows) if (!seen.has(row.member)) seen.set(row.member, row.summary);
    return seen;
  }

  /** What one call cost, so a run can be priced and capped. */
  recordUsage(runId: string, member: string, usage: Usage) {
    this.db
      .prepare(
        'insert into usage(run_id, member, input_tokens, output_tokens, cache_read, cache_write, cost_usd, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(runId, member, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.costUsd, now());
  }

  spend(runId: string): UsageTotals {
    const row = this.db
      .prepare(
        'select count(*) as calls, coalesce(sum(input_tokens), 0) as input, coalesce(sum(output_tokens), 0) as output, coalesce(sum(cache_read), 0) as cache_read, coalesce(sum(cache_write), 0) as cache_write, sum(cost_usd) as cost from usage where run_id = ?',
      )
      .get(runId) as { calls: number; input: number; output: number; cache_read: number; cache_write: number; cost: number | null };
    return {
      calls: row.calls,
      input: row.input,
      output: row.output,
      cacheRead: row.cache_read,
      cacheWrite: row.cache_write,
      // Providers that do not price their calls leave the cost unknown.
      costUsd: row.cost ?? null,
    };
  }

  spendByMember(runId: string) {
    const rows = this.db
      .prepare(
        'select member, count(*) as calls, coalesce(sum(input_tokens), 0) as input, coalesce(sum(output_tokens), 0) as output, coalesce(sum(cache_read), 0) as cache_read, coalesce(sum(cache_write), 0) as cache_write, sum(cost_usd) as cost from usage where run_id = ? group by member order by member',
      )
      .all(runId) as Array<{
      member: string;
      calls: number;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      cost: number | null;
    }>;
    return rows.map((row) => ({
      member: row.member,
      calls: row.calls,
      input: row.input,
      output: row.output,
      cacheRead: row.cache_read,
      cacheWrite: row.cache_write,
      costUsd: row.cost ?? null,
    }));
  }

  addWorktree(runId: string, w: { member: string; path: string; branch: string; base: string }) {
    this.db
      .prepare('insert or replace into worktrees(run_id, member, path, branch, base) values (?, ?, ?, ?, ?)')
      .run(runId, w.member, w.path, w.branch, w.base);
  }

  listWorktrees(runId: string) {
    return this.db.prepare('select member, path, branch, base from worktrees where run_id = ? order by rowid').all(runId) as Array<{
      member: string;
      path: string;
      branch: string;
      base: string;
    }>;
  }

  turns(runId: string) {
    return this.db.prepare('select * from turns where run_id = ? order by id').all(runId) as Array<{
      member: string;
      n: number;
      exit_code: number | null;
      error: string | null;
      reply: string | null;
    }>;
  }
}
