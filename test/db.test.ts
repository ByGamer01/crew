import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';

function store() {
  const s = new Store(':memory:');
  s.createRun('r1', 'ship it');
  s.addMember('r1', { name: 'ana', provider: 'claude', model: null, role: null });
  s.addMember('r1', { name: 'bruno', provider: 'agy', model: null, role: null });
  return s;
}

test('tasks are born unclaimed and the first claim wins', () => {
  const s = store();
  const id = s.addTask('r1', 'guard the endpoint', null);

  assert.equal(s.unclaimedTasks('r1').length, 1);
  assert.equal(s.claimTask('r1', id, 'ana'), true);
  assert.equal(s.claimTask('r1', id, 'bruno'), false, 'second claim must lose');

  assert.equal(s.unclaimedTasks('r1').length, 0);
  assert.equal(s.openTasksFor('r1', 'ana').length, 1);
  assert.equal(s.openTasksFor('r1', 'bruno').length, 0);
  s.close();
});

test('only the owner closes a task, and a closed task is closed for good', () => {
  const s = store();
  const id = s.addTask('r1', 'write the test', 'ana');

  assert.equal(s.claimTask('r1', id, 'ana'), true, 'claiming your own task is a no-op');
  assert.equal(s.claimTask('r1', id, 'bruno'), false, 'somebody else owns it');
  assert.equal(s.completeTask('r1', id, 'not mine', 'bruno'), false, 'a stranger cannot close it');

  assert.equal(s.completeTask('r1', id, 'done in test/pay.test.ts', 'ana'), true);
  assert.equal(s.completeTask('r1', id, 'again', 'ana'), false);
  assert.equal(s.claimTask('r1', id, 'ana'), false);
  assert.equal(s.listTasks('r1')[0].result, 'done in test/pay.test.ts');
  s.close();
});

test('an unowned task can be closed by whoever takes it', () => {
  const s = store();
  const id = s.addTask('r1', 'docs', null);
  assert.equal(s.completeTask('r1', id, 'wrote it', 'bruno'), true);
  s.close();
});

test('mail is unread once, only for its recipient, and can hang off a task', () => {
  const s = store();
  s.send('r1', 'ana', 'bruno', 'reuse the guard', 4);

  const unread = s.unreadFor('r1', 'bruno');
  assert.equal(unread.length, 1);
  assert.equal(unread[0].task_id, 4);
  assert.equal(s.unreadFor('r1', 'ana').length, 0);

  s.markRead(unread.map((m) => m.id));
  assert.equal(s.unreadFor('r1', 'bruno').length, 0);
  assert.equal(s.messages('r1')[0].task_id, 4);
  s.close();
});

test('questions for the human are separated from peer mail', () => {
  const s = store();
  s.send('r1', 'ana', 'bruno', 'peer to peer', null);
  s.send('r1', 'bruno', 'human', 'should I touch the schema?', 2);

  const questions = s.questionsForHuman('r1');
  assert.equal(questions.length, 1);
  assert.equal(questions[0].from_name, 'bruno');
  assert.equal(questions[0].task_id, 2);
  assert.equal(s.unreadFor('r1', 'bruno').length, 1);
  s.close();
});

test('the human can write into the mailbox', () => {
  const s = store();
  s.say('r1', ['ana'], 'keep it in the middleware');
  const [mail] = s.unreadFor('r1', 'ana');
  assert.equal(mail.from_name, 'you');
  assert.equal(mail.body, 'keep it in the middleware');
  s.close();
});

test('turns are counted per member', () => {
  const s = store();
  s.recordTurn('r1', 'bruno', 1, 0, null, new Date().toISOString());
  s.bumpTurns('r1', 'bruno');
  const member = s.listMembers('r1').find((m) => m.name === 'bruno');
  assert.equal(member?.turns, 1);
  assert.equal(s.turns('r1').length, 1);
  s.close();
});

test('runs start in work mode and the mode can be switched', () => {
  const s = new Store(':memory:');
  s.createRun('r1', 'ship it');
  assert.equal(s.getRun('r1')?.mode, 'work');

  s.createRun('r2', 'plan first', 'plan');
  assert.equal(s.getRun('r2')?.mode, 'plan');

  s.setRunMode('r2', 'work');
  assert.equal(s.getRun('r2')?.mode, 'work');
  assert.equal(s.listRuns()[0].mode, 'work');
  s.close();
});

test('a database from before the mode, flow and author columns is migrated, not thrown away', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-migrate-'));
  const path = join(dir, 'crew.db');

  // A crew 0.8 database: runs without `mode`, recorded as schema 4.
  const before = new Store(path);
  before.createRun('r1', 'old run');
  before.close();
  const raw = new DatabaseSync(path);
  for (const [table, column] of [['runs', 'mode'], ['runs', 'flow'], ['runs', 'lead'], ['tasks', 'author'], ['members', 'session']]) {
    raw.exec(`alter table ${table} drop column ${column}`);
  }
  raw.exec('pragma user_version = 4');
  raw.close();

  const after = new Store(path);
  assert.equal(after.getRun('r1')?.goal, 'old run', 'the history survives the migration');
  assert.equal(after.getRun('r1')?.mode, 'work', 'the new column lands with its default');
  assert.equal(after.getRun('r1')?.flow, 'peers');
  after.addTask('r1', 'still works', null, 'ana');
  assert.equal(after.listTasks('r1')[0].author, 'ana');
  after.close();
});

test('a message limit keeps the newest, in order', () => {
  const s = store();
  for (let i = 1; i <= 5; i++) s.send('r1', 'ana', 'bruno', `m${i}`, null);
  assert.deepEqual(s.messages('r1', 2).map((m) => m.body), ['m4', 'm5']);
  s.close();
});

test('the .crew folder keeps itself out of git', () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ignore-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  new Store(join(repo, '.crew', 'crew.db')).close();
  writeFileSync(join(repo, '.crew', 'runs.md'), 'a prompt with /Users/someone/secret');
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
  assert.equal(status.trim(), '', 'nothing under .crew shows up for git');
});

test('a message to everyone is stored once per reader under one timestamp', () => {
  const s = new Store(':memory:');
  s.createRun('r1', 'goal');
  s.say('r1', ['ana', 'bruno', 'cara'], 'stop and review');
  const stamps = new Set(s.messages('r1').map((m) => m.created_at));
  assert.equal(s.messages('r1').length, 3);
  assert.equal(stamps.size, 1, 'the window merges the copies by their timestamp');
  s.close();
});

test('a run that fails after a pass that wrote a report keeps that report', () => {
  const s = new Store(':memory:');
  s.createRun('r1', 'goal');
  s.finishRun('r1', 'done', '# the first pass');
  s.reopenRun('r1');
  s.finishRun('r1', 'failed');
  assert.equal(s.getRun('r1')?.report, '# the first pass');
  assert.equal(s.getRun('r1')?.status, 'failed');
  s.close();
});

test('a task is dropped by its author, its owner, or anyone when unowned', () => {
  const s = new Store(':memory:');
  s.createRun('r1', 'goal');
  const given = s.addTask('r1', 'given to bruno', 'bruno', 'ana', true);
  const free = s.addTask('r1', 'nobody owns this', null, 'ana');
  assert.equal(s.dropTask('r1', given, 'not needed', 'cara'), false, 'a stranger cannot drop it');
  assert.equal(s.dropTask('r1', given, 'not needed', 'ana'), true, 'its author can');
  assert.equal(s.dropTask('r1', free, 'duplicate', 'cara'), true, 'anyone can drop an unowned one');
  assert.equal(s.getTask('r1', given)?.status, 'done');
  assert.match(s.getTask('r1', free)?.result ?? '', /dropped by cara: duplicate/);
  s.close();
});

test('tasks from before per-chat numbers keep theirs; a new chat starts at #1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-migrate-n-'));
  const path = join(dir, 'crew.db');
  const before = new Store(path);
  before.createRun('r1', 'first chat');
  before.addTask('r1', 'one', null);
  before.createRun('r2', 'second chat');
  before.addTask('r2', 'two', null);
  before.addTask('r2', 'three', null, null, false, 2);
  before.close();
  // A schema 9 database: one id across every run, no per-run number.
  const raw = new DatabaseSync(path);
  raw.exec('drop index tasks_run_n');
  raw.exec('alter table tasks drop column n');
  raw.exec('pragma user_version = 9');
  raw.close();

  const after = new Store(path);
  assert.deepEqual(after.listTasks('r2').map((t) => t.id), [2, 3], 'old numbers stay what agents and messages used');
  assert.equal(after.waitsFor('r2', 3), 2, 'a wait still points at its task');
  assert.equal(after.addTask('r2', 'four', null), 4);
  after.createRun('r3', 'third chat');
  assert.equal(after.addTask('r3', 'fresh', null), 1);
  after.close();
});

test('releasing a member frees everything it has open, waiting tasks included, and nothing else', () => {
  const s = store();
  const closed = s.addTask('r1', 'closed', 'ana', 'bruno', true);
  s.completeTask('r1', closed, 'did it', 'ana');
  const given = s.addTask('r1', 'given', 'ana', 'bruno', true);
  const waiting = s.addTask('r1', 'once that is done', 'ana', 'bruno', true, given);
  s.addTask('r1', 'bruno keeps this', 'bruno');
  assert.deepEqual(s.releaseTasks('r1', 'ana').map((t) => t.id), [given, waiting]);
  // `given` goes too: whoever claims it next was not handed it by its author.
  assert.deepEqual(s.listTasks('r1').map((t) => [t.assignee, t.given]), [['ana', 1], [null, 0], [null, 0], ['bruno', 0]]);
  assert.equal(s.claimTask('r1', given, 'bruno'), true);
  s.close();
});
