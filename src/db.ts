import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type MemberRow = {
  name: string;
  provider: string;
  model: string | null;
  role: string | null;
};

export type TaskRow = {
  id: number;
  title: string;
  assignee: string;
  status: 'open' | 'done';
  result: string | null;
};

export type MessageRow = {
  id: number;
  from_name: string;
  to_name: string;
  body: string;
  read: number;
  created_at: string;
};

const SCHEMA = `
create table if not exists runs (
  id text primary key,
  goal text not null,
  status text not null default 'running',
  started_at text not null,
  ended_at text,
  report text
);
create table if not exists members (
  run_id text not null,
  name text not null,
  provider text not null,
  model text,
  role text,
  turns integer not null default 0,
  primary key (run_id, name)
);
create table if not exists tasks (
  id integer primary key autoincrement,
  run_id text not null,
  title text not null,
  assignee text not null,
  status text not null default 'open',
  result text,
  created_at text not null
);
create table if not exists messages (
  id integer primary key autoincrement,
  run_id text not null,
  from_name text not null,
  to_name text not null,
  body text not null,
  read integer not null default 0,
  created_at text not null
);
create table if not exists turns (
  id integer primary key autoincrement,
  run_id text not null,
  member text not null,
  n integer not null,
  exit_code integer,
  error text,
  started_at text not null,
  ended_at text not null
);
`;

const now = () => new Date().toISOString();

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  createRun(id: string, goal: string) {
    this.db.prepare('insert into runs(id, goal, started_at) values (?, ?, ?)').run(id, goal, now());
  }

  finishRun(id: string, status: 'done' | 'failed', report?: string) {
    this.db
      .prepare('update runs set status = ?, ended_at = ?, report = ? where id = ?')
      .run(status, now(), report ?? null, id);
  }

  getRun(id: string) {
    return this.db.prepare('select * from runs where id = ?').get(id) as
      | { id: string; goal: string; status: string; started_at: string; ended_at: string | null; report: string | null }
      | undefined;
  }

  latestRun() {
    return this.db.prepare('select * from runs order by started_at desc limit 1').get() as
      | { id: string; goal: string; status: string; started_at: string }
      | undefined;
  }

  addMember(runId: string, m: MemberRow) {
    this.db
      .prepare('insert or replace into members(run_id, name, provider, model, role) values (?, ?, ?, ?, ?)')
      .run(runId, m.name, m.provider, m.model, m.role);
  }

  listMembers(runId: string) {
    return this.db.prepare('select * from members where run_id = ? order by rowid').all(runId) as Array<
      MemberRow & { turns: number }
    >;
  }

  bumpTurns(runId: string, name: string) {
    this.db.prepare('update members set turns = turns + 1 where run_id = ? and name = ?').run(runId, name);
  }

  addTask(runId: string, title: string, assignee: string) {
    this.db
      .prepare('insert into tasks(run_id, title, assignee, created_at) values (?, ?, ?, ?)')
      .run(runId, title, assignee, now());
  }

  listTasks(runId: string) {
    return this.db
      .prepare('select id, title, assignee, status, result from tasks where run_id = ? order by id')
      .all(runId) as TaskRow[];
  }

  openTasksFor(runId: string, assignee: string) {
    return this.db
      .prepare("select id, title, assignee, status, result from tasks where run_id = ? and assignee = ? and status = 'open' order by id")
      .all(runId, assignee) as TaskRow[];
  }

  completeTask(runId: string, id: number, result: string) {
    this.db
      .prepare("update tasks set status = 'done', result = ? where run_id = ? and id = ?")
      .run(result, runId, id);
  }

  send(runId: string, from: string, to: string, body: string) {
    this.db
      .prepare('insert into messages(run_id, from_name, to_name, body, created_at) values (?, ?, ?, ?, ?)')
      .run(runId, from, to, body, now());
  }

  unreadFor(runId: string, name: string) {
    return this.db
      .prepare('select id, from_name, to_name, body, read, created_at from messages where run_id = ? and to_name = ? and read = 0 order by id')
      .all(runId, name) as MessageRow[];
  }

  markRead(ids: number[]) {
    const stmt = this.db.prepare('update messages set read = 1 where id = ?');
    for (const id of ids) stmt.run(id);
  }

  messages(runId: string, limit = 200) {
    return this.db
      .prepare('select id, from_name, to_name, body, read, created_at from messages where run_id = ? order by id limit ?')
      .all(runId, limit) as MessageRow[];
  }

  recordTurn(runId: string, member: string, n: number, exitCode: number | null, error: string | null, startedAt: string) {
    this.db
      .prepare('insert into turns(run_id, member, n, exit_code, error, started_at, ended_at) values (?, ?, ?, ?, ?, ?, ?)')
      .run(runId, member, n, exitCode, error, startedAt, now());
  }

  turns(runId: string) {
    return this.db.prepare('select * from turns where run_id = ? order by id').all(runId) as Array<{
      member: string;
      n: number;
      exit_code: number | null;
      error: string | null;
    }>;
  }
}
