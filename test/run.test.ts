import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { runTeam } from '../src/run.ts';
import type { Config } from '../src/config.ts';

// The custom provider runs a shell command, so the whole loop can be exercised
// without calling a real agent. It answers differently on the first round.
const PEER = [
  "printf '%s' {prompt} | grep -q 'first round'",
  "&& printf '%s\\n' '```crew' 'task add: write the guard' 'done: board written' '```'",
  "|| printf '%s\\n' '```crew' 'task claim 1' 'task done 1: guard written' 'msg ana #1: the guard is in src/pay.ts' 'msg human: keep the guard or move it to middleware?' 'done: closed it' '```'",
].join(' ');

const peers: Config = {
  members: [
    { name: 'ana', provider: 'custom', command: PEER },
    { name: 'bruno', provider: 'custom', command: PEER },
  ],
  limits: { maxTurns: 2, timeoutSeconds: 30 },
};

test('two peers write the board together and each owns what it wrote', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-peers-'));
  const result = await runTeam({ repo, goal: 'add the retry guard', config: peers });

  assert.equal(result.failures.length, 0);
  assert.ok(existsSync(result.reportPath));

  // Nobody was told what to do: both peers wrote a task in the first round,
  // and what each wrote belongs to them.
  assert.equal(result.tasks.length, 2);
  assert.deepEqual(result.tasks.map((t) => t.assignee).sort(), ['ana', 'bruno']);

  const closed = result.tasks.filter((t) => t.status === 'done');
  assert.equal(closed.length, 1, 'the fake only closes #1, so the other task stays open');
  assert.equal(closed[0].id, 1);
  assert.equal(closed[0].assignee, result.tasks.find((t) => t.id === 1)?.assignee, 'whoever wrote it closes it');

  const about = result.messages.filter((m) => m.task_id !== null);
  assert.ok(about.length > 0, 'messages should be able to hang off a task');
  assert.ok(result.messages.some((m) => m.to_name === 'human'), 'a peer can ask the human');

  const report = readFileSync(result.reportPath, 'utf8');
  assert.match(report, /## Board/);
  assert.match(report, /## Conversation/);
  assert.match(report, /## Needs you/);
  assert.match(report, /keep the guard or move it to middleware/);
  assert.match(report, /write the guard/);
  assert.match(report, /peers/);

  const turns = readdirSync(join(repo, '.crew', 'runs', result.runId, 'turns'));
  assert.ok(turns.some((f) => f.startsWith('ana-')));
  assert.ok(turns.some((f) => f.startsWith('bruno-')));

  const store = new Store(join(repo, '.crew', 'crew.db'));
  assert.equal(store.getRun(result.runId)?.status, 'done');
  store.close();
});

test('the run stops when the board is empty, even with rounds left', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-idle-'));
  const result = await runTeam({
    repo,
    goal: 'one small thing',
    config: {
      members: [{ name: 'ana', provider: 'custom', command: PEER }],
      limits: { maxTurns: 5, timeoutSeconds: 30 },
    },
  });

  const store = new Store(join(repo, '.crew', 'crew.db'));
  const ana = store.listMembers(result.runId).find((m) => m.name === 'ana');
  assert.equal(ana?.turns, 2, 'one turn to write the board, one to close the task');
  assert.equal(result.rounds, 1);
  assert.equal(result.tasks[0].status, 'done');
  store.close();
});

test('a peer that ignores the protocol is not called again', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-mute-'));
  const result = await runTeam({
    repo,
    goal: 'say nothing',
    config: {
      members: [
        { name: 'ana', provider: 'custom', command: 'echo silent' },
        { name: 'bruno', provider: 'custom', command: 'echo silent' },
      ],
      limits: { maxTurns: 3, timeoutSeconds: 30 },
    },
  });

  const store = new Store(join(repo, '.crew', 'crew.db'));
  for (const member of store.listMembers(result.runId)) {
    assert.equal(member.turns, 1, `${member.name} should run once, not once per round`);
  }
  // Nobody wrote a task, so the goal itself lands on the board, unclaimed.
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].assignee, null);
  store.close();
});
