import test from 'node:test';
import assert from 'node:assert/strict';
import { peerPrompt, renderBoard } from '../src/prompt.ts';
import { Store } from '../src/db.ts';
import type { Config } from '../src/config.ts';

const config: Config = {
  members: [
    { name: 'ana', provider: 'claude' },
    { name: 'bruno', provider: 'agy' },
  ],
};

const base = {
  config,
  goal: 'ship it',
  member: config.members[0],
  board: '(empty)',
  inbox: '(no new messages)',
  mine: '',
  round: 2,
  maxTurns: 4,
};

test('a peer sees what the others did on their last turn', () => {
  const prompt = peerPrompt({ ...base, others: [{ name: 'bruno', text: 'added the retry guard in src/pay.ts' }] });
  assert.match(prompt, /What the others did/);
  assert.match(prompt, /bruno: added the retry guard/);
});

test('without a recap the section is absent', () => {
  assert.doesNotMatch(peerPrompt(base), /What the others did/);
});

test('worktrees change what the prompt says about the folder', () => {
  const prompt = peerPrompt({
    ...base,
    worktree: { branch: 'crew/r1/ana', path: '/tmp/r1/ana' },
  });
  assert.match(prompt, /your own copy of the repository/);
  assert.match(prompt, /crew\/r1\/ana/);
  assert.doesNotMatch(peerPrompt(base), /your own copy/);
});

test('the protocol rules ride once, not every round', () => {
  assert.match(peerPrompt(base), /Protocol rules:/);
  assert.doesNotMatch(peerPrompt({ ...base, rules: false }), /Protocol rules:/);
});

test('only a member that can run commands is told to keep a reusable script', () => {
  const runner = peerPrompt({ ...base, member: { name: 'ana', provider: 'claude', permission: 'full' } });
  assert.match(runner, /\.crew\/blocks\//);
  assert.doesNotMatch(peerPrompt(base), /\.crew\/blocks\//);
  // Planning it cannot write a file, script included.
  assert.doesNotMatch(peerPrompt({ ...base, member: { name: 'ana', provider: 'claude', permission: 'full' }, mode: 'plan' }), /\.crew\/blocks\//);
});

test('the board folds old closed tasks instead of growing forever', () => {
  const store = new Store(':memory:');
  store.createRun('r1', 'goal');
  for (let i = 0; i < 12; i++) {
    const id = store.addTask('r1', `task ${i}`, null);
    store.completeTask('r1', id, `done ${i}`, 'anyone');
  }
  store.addTask('r1', 'still open', null);

  const board = renderBoard(store, 'r1');
  assert.match(board, /4 older closed task\(s\) folded away: ids #1 #2 #3 #4/);
  assert.match(board, /#13 \[unclaimed\] still open/);
  assert.match(board, /#12 \[done\] task 11/);
  assert.doesNotMatch(board, /#1 \[done\]/, 'the oldest closed tasks are the ones folded');
  store.close();
});

test('plan mode asks for proposals and forbids editing', () => {
  const prompt = peerPrompt({ ...base, round: 0, mode: 'plan' });
  assert.match(prompt, /PLANNING phase/);
  assert.match(prompt, /proposals only: in planning nobody owns or executes anything/);
  assert.match(prompt, /Do NOT claim tasks, close tasks or edit files/);
  assert.match(prompt, /disagreement is the point of planning/);
});

test('work mode keeps the claiming instructions', () => {
  const prompt = peerPrompt({ ...base, mode: 'work' });
  assert.match(prompt, /task claim <id>/);
  assert.doesNotMatch(prompt, /PLANNING phase/);
});

test('peers learn the run ends with the board, so a review goes on it', () => {
  assert.match(peerPrompt({ ...base, mode: 'work' }), /run ends once every task on the board is closed/);
  assert.doesNotMatch(peerPrompt({ ...base, round: 0, mode: 'plan' }), /run ends once every task/);
});

test('a mode switch is announced in the next prompt', () => {
  const toWork = peerPrompt({ ...base, mode: 'work', modeChanged: true });
  assert.match(toWork, /switched this run to WORK mode/);
  const toPlan = peerPrompt({ ...base, mode: 'plan', modeChanged: true });
  assert.match(toPlan, /switched this run to PLANNING mode/);
  assert.doesNotMatch(peerPrompt({ ...base, mode: 'work' }), /switched this run/);
});

test('the flow tells each member its part: lead, worker or relay stage', () => {
  const lead = peerPrompt({ ...base, round: 0, flow: { kind: 'lead', lead: 'ana' } });
  assert.match(lead, /the lead of a crew of 2/);
  assert.match(lead, /task add for <member>/);
  assert.doesNotMatch(lead, /no leader/);
  assert.match(peerPrompt({ ...base, round: 1, flow: { kind: 'lead', lead: 'ana' } }), /yours to hand out \(`task claim <id> for <member>`\)/);

  const worker = peerPrompt({ ...base, member: config.members[1], flow: { kind: 'lead', lead: 'ana' } });
  assert.match(worker, /ana leads this run/);
  assert.match(worker, /nothing given to you yet/);
  assert.doesNotMatch(worker, /take something unclaimed/);

  const first = peerPrompt({ ...base, round: 0, flow: { kind: 'relay', order: ['ana', 'bruno'], stage: 0 } });
  assert.match(first, /relay: ana → bruno/);
  assert.match(first, /You go first/);
  assert.match(first, /msg bruno: <what you did/);
  const last = peerPrompt({ ...base, member: config.members[1], round: 1, flow: { kind: 'relay', order: ['ana', 'bruno'], stage: 1 } });
  assert.match(last, /You are the last stage/);
  assert.match(last, /give it back with `task add for <member>/);
});

test('with a check in crew.json, members are told crew runs it for them', async () => {
  const { peerPrompt } = await import('../src/prompt.ts');
  const config = { members: [{ name: 'claude', provider: 'claude' }, { name: 'agy', provider: 'agy', permission: 'full' as const }], check: 'npm test' };
  const args = { config, goal: 'g', board: '', inbox: '', mine: '', round: 1, maxTurns: 4, mode: 'work' as const, modeChanged: false };
  for (const flow of [{ kind: 'peers' as const }, { kind: 'lead' as const, lead: 'claude' }]) {
    const edits = peerPrompt({ ...args, member: config.members[0], flow });
    assert.match(edits, /crew runs `npm test`/);
    assert.match(edits, /You cannot run commands: do not try/);
    assert.doesNotMatch(peerPrompt({ ...args, member: config.members[1], flow }), /You cannot run commands/);
  }
  assert.doesNotMatch(peerPrompt({ ...args, config: { members: config.members }, member: config.members[0] }), /crew runs/);
});

test('task numbers are counted per chat, and the board says which comes next', () => {
  const store = new Store(':memory:');
  store.createRun('old', 'earlier');
  store.addTask('old', 'an earlier task', null);
  store.addTask('old', 'another', null);
  store.createRun('new', 'now');
  assert.match(renderBoard(store, 'new'), /a task added now gets #1/);
  assert.equal(store.addTask('new', 'first here', null), 1);
  assert.match(renderBoard(store, 'new'), /a task added now gets #2/);
  // The same number in two chats points at that chat's own task.
  assert.equal(store.claimTask('new', 1, 'ana'), true);
  assert.equal(store.listTasks('old')[0].assignee, null);
  store.close();
});

test('working peers open with the first member splitting the goal for the rest', () => {
  const crew: Config = { members: [{ name: 'ana', provider: 'claude', role: 'review' }, { name: 'bruno', provider: 'agy' }] };
  const first = peerPrompt({ ...base, config: crew, member: crew.members[0], round: 0 });
  assert.match(first, /You go first: split it on the board/);
  assert.match(first, /task add for <member>:`: bruno\./);
  const second = peerPrompt({ ...base, config: crew, member: crew.members[1], round: 0 });
  assert.match(second, /ana went first and wrote the split/);
  assert.match(second, /Do what it handed you/);
  assert.doesNotMatch(peerPrompt({ ...base, config: crew, member: crew.members[1] }), /went first/);
  assert.doesNotMatch(peerPrompt({ ...base, config: crew, member: crew.members[1], round: 0, mode: 'plan' }), /went first/);
  const alone: Config = { members: [{ name: 'ana', provider: 'claude' }] };
  assert.doesNotMatch(peerPrompt({ ...base, config: alone, member: alone.members[0], round: 0 }), /You go first/);
});
