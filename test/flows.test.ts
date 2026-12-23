import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.ts';
import { runTeam } from '../src/run.ts';
import type { Config } from '../src/config.ts';

const AGENT = `node ${fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))} {prompt}`;
const crew = (...names: string[]): Config => ({
  members: names.map((name) => ({ name, provider: 'custom', command: AGENT })),
  limits: { maxTurns: 6, timeoutSeconds: 30 },
});
const repo = () => mkdtempSync(join(tmpdir(), 'crew-flow-'));
const turnsOf = (dir: string, runId: string) => {
  const store = new Store(join(dir, '.crew', 'crew.db'));
  const turns = store.turns(runId).map((t) => `${t.member}@${t.n}`);
  const run = store.getRun(runId);
  store.close();
  return { turns, run };
};

test('a lead hands the work out, reviews what comes back and asks for a fix', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config: crew('ana', 'bruno', 'cara'), flow: 'lead', lead: 'ana' });

  assert.deepEqual(
    result.tasks.map((t) => [t.title, t.assignee, t.status]),
    [
      ['write the guard', 'bruno', 'done'],
      ['test the guard', 'cara', 'done'],
      ['round to cents', 'bruno', 'done'],
    ],
  );
  // Each closed task went back to the lead, who wrote it.
  const back = result.messages.filter((m) => m.to_name === 'ana' && m.body.startsWith('closed #'));
  assert.equal(back.length, 3);

  const { turns, run } = turnsOf(dir, result.runId);
  assert.equal(run?.flow, 'lead');
  assert.equal(run?.lead, 'ana');
  // Only the lead reads the repo first; the workers start once they have work.
  assert.deepEqual(turns.filter((t) => t.endsWith('@0')), ['ana@0']);
  assert.ok(turns.includes('bruno@1') && turns.includes('cara@1'));
  // The lead reviews after the first results and again after the fix, then the run stops.
  assert.ok(turns.includes('ana@2') && turns.includes('ana@4'));
  assert.ok(!turns.includes('cara@3'), 'a worker with nothing to do is not called');
});

test('a relay passes the work along in order, then stops when nothing is left', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config: crew('ana', 'bruno', 'cara'), flow: 'relay' });

  const { turns, run } = turnsOf(dir, result.runId);
  assert.equal(run?.flow, 'relay');
  assert.deepEqual(turns, ['ana@0', 'bruno@1', 'cara@2'], 'one stage after the other, nobody twice');
  assert.ok(result.messages.some((m) => m.from_name === 'ana' && m.to_name === 'bruno'), 'the first stage hands over');
  assert.deepEqual(
    result.tasks.map((t) => [t.title, t.assignee, t.status]),
    [['document the guard', 'cara', 'done']],
    'work left for a later stage is done there',
  );
});

test('a follow-up continues the same run, board and sessions', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno');
  const first = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  const again = await runTeam({ repo: dir, goal: '', config, resume: { runId: first.runId, message: 'also log retries' } });

  assert.equal(again.runId, first.runId);
  const { turns, run } = turnsOf(dir, first.runId);
  assert.equal(run?.status, 'done');
  assert.equal(run?.goal, 'add the retry guard', 'the goal stays the one the thread started with');
  // In a lead run the follow-up goes to the lead, numbered after the turns already taken.
  const before = Math.max(...turns.slice(0, -1).map((t) => Number(t.split('@')[1])));
  assert.equal(turns.at(-1), `ana@${before + 1}`);
  assert.ok(again.messages.some((m) => m.from_name === 'ana' && m.to_name === 'human' && m.body.includes('follow-up')));
});

test('a member asks a teammate and goes on with the answer in the same round', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'ask before you hand out the guard work', config: crew('ana', 'bruno'), flow: 'lead', lead: 'ana' });

  const { turns } = turnsOf(dir, result.runId);
  // ana asks, bruno answers, ana goes on: three calls, all in round 0.
  assert.deepEqual(turns.slice(0, 3), ['ana@0', 'bruno@0', 'ana@0']);
  assert.equal(result.tasks[0].title, 'extend the guard (bruno says the guard lives in src/pay.ts)');
  assert.equal(result.tasks[0].assignee, 'bruno');
  // The question and the answer are in the thread, already read.
  assert.ok(result.messages.some((m) => m.from_name === 'ana' && m.to_name === 'bruno' && m.body === 'where does the guard live?' && m.read === 1));
  assert.ok(result.messages.some((m) => m.from_name === 'bruno' && m.to_name === 'ana' && m.body.includes('src/pay.ts') && m.read === 1));
});

test("the project's check reopens a task it fails, and the closer fixes it", async () => {
  const dir = repo();
  const config = { ...crew('ana'), check: 'test -f fixed || { echo "fixed is missing"; exit 1; }' };
  const result = await runTeam({ repo: dir, goal: 'make it pass', config, flow: 'lead', lead: 'ana' });

  assert.ok(result.tasks.length > 0 && result.tasks.every((t) => t.status === 'done'));
  const checks = result.messages.filter((m) => m.from_name === 'check').map((m) => m.body);
  // The first close fails the check (output included) and reopens; the second passes quietly.
  assert.ok(checks.some((b) => b.includes('failed after #1') && b.includes('fixed is missing')));
  assert.deepEqual(turnsOf(dir, result.runId).turns, ['ana@0', 'ana@1', 'ana@2']);
  assert.deepEqual(result.check, { command: config.check, passed: true, after: '#1, #2' });
  // The report says how the check ended, for whoever reads it in the morning.
  const report = readFileSync(result.reportPath, 'utf8');
  assert.match(report, /Check `test -f fixed.*` passed after #\d/);
  // The failure output stays in the mailbox, not pasted once per reopened task.
  assert.match(report, /failed after #1 was closed, so it is open again for ana:\n/);
});

test('a check that never passes reopens a task twice, then leaves it to a human', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'make it pass', config: { ...crew('ana'), check: 'printf "add %s\\n" broken; exit 1' }, flow: 'lead', lead: 'ana' });

  assert.ok(result.tasks.every((t) => t.status === 'done'));
  assert.ok(result.messages.some((m) => m.from_name === 'check' && m.body.includes('stays closed for a human')));
  // Closed in rounds 1-3, reopened only twice; round 4 is the lead reading the final failure.
  assert.deepEqual(turnsOf(dir, result.runId).turns, ['ana@0', 'ana@1', 'ana@2', 'ana@3', 'ana@4']);
  // The failure that stands is in the report once, for the human it was left to.
  const report = readFileSync(result.reportPath, 'utf8');
  assert.equal(report.split('add broken').length - 1, 1);
});

test('a follow-up for a member who left crew.json is refused, not swallowed', async () => {
  const dir = repo();
  const first = await runTeam({ repo: dir, goal: 'add the retry guard', config: crew('ana', 'bruno', 'cara'), flow: 'lead', lead: 'ana' });
  await assert.rejects(
    runTeam({ repo: dir, goal: '', config: crew('bruno', 'cara'), resume: { runId: first.runId, message: 'one more thing' } }),
    /ana is no longer in crew.json/,
  );
});

test('a run remembers who handed what, and each member\'s effort', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[1].effort = 'low';
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  const store = new Store(join(dir, '.crew', 'crew.db'));
  const members = store.listMembers(result.runId);
  const tasks = store.listTasks(result.runId);
  store.close();
  assert.equal(members.find((m) => m.name === 'bruno')?.effort, 'low');
  // Every task here was handed out by the lead.
  assert.ok(tasks.length > 0 && tasks.every((t) => t.given === 1));
});

test('with worktrees, the check passes only if it passes in every checkout', async () => {
  const dir = repo();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  // Fails only in bruno's checkout, as a test broken by bruno's change would.
  const config = { ...crew('ana', 'bruno', 'cara'), worktrees: true, check: 'test "$(basename "$PWD")" != bruno' };
  config.limits = { maxTurns: 1, timeoutSeconds: 30 };
  // cara closes last, so a check that only kept the last checkout's result would say "passed".
  config.members[2].env = { FAKE_SLOW: '1' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.equal(result.check?.passed, false);
  // The window reads it from the run, not from the last message.
  assert.equal(turnsOf(dir, result.runId).run?.check_passed, 0);
  const status = execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'status'], { cwd: dir, encoding: 'utf8' });
  assert.match(status, /check: +failed the last time crew ran it/);
});

test('a lead that is not in the crew is refused before anything runs', async () => {
  await assert.rejects(runTeam({ repo: repo(), goal: 'x', config: crew('ana'), flow: 'lead', lead: 'zoe' }), /not in the crew/);
});

test('a task that waits for another is not worked, or woken for, until that one closes', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'write the guard, and its test once it exists', config: crew('ana', 'bruno', 'cara'), flow: 'lead', lead: 'ana' });
  const { turns } = turnsOf(dir, result.runId);
  // bruno writes the guard in round 1; cara is woken only after that, in round 2.
  assert.ok(turns.includes('bruno@1'), turns.join(' '));
  assert.ok(!turns.includes('cara@1'), `cara waited: ${turns.join(' ')}`);
  assert.ok(turns.includes('cara@2'), turns.join(' '));
  assert.deepEqual(result.tasks.map((t) => [t.title, t.assignee, t.status]), [
    ['write the guard', 'bruno', 'done'],
    ['test the guard', 'cara', 'done'],
  ]);
});

test('a check that already fails before the run is shown to the first round only', async () => {
  const dir = repo();
  const config = { ...crew('ana'), check: 'echo "old failure in add()"; exit 1', limits: { maxTurns: 2, timeoutSeconds: 30 } };
  config.members[0].env = { FAKE_TAKE: '1' };
  const result = await runTeam({ repo: dir, goal: 'write the guard', config });
  const turn = (n: string) => readFileSync(join(dir, '.crew', 'runs', result.runId, 'turns', `ana-${n}.md`), 'utf8').split('## reply')[0];
  assert.match(turn('00'), /already fails[\s\S]*old failure in add\(\)/);
  assert.doesNotMatch(turn('01'), /already fails/);
});

test('in a relay every stage hears that the check already failed, on its first turn', async () => {
  const dir = repo();
  const config = { ...crew('ana', 'bruno'), check: 'echo "old failure"; exit 1', limits: { maxTurns: 1, timeoutSeconds: 30 } };
  const result = await runTeam({ repo: dir, goal: 'write the guard', config, flow: 'relay' });
  const prompt = (f: string) => readFileSync(join(dir, '.crew', 'runs', result.runId, 'turns', f), 'utf8').split('## reply')[0];
  assert.match(prompt('bruno-01.md'), /already fails[\s\S]*old failure/);
});

test('working peers open with the first member alone; the rest start from its board', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config: crew('ana', 'bruno', 'cara') });
  const { turns } = turnsOf(dir, result.runId);
  assert.equal(turns[0], 'ana@0', 'the opener finishes before anyone else starts');
  const prompt = (who: string) => readFileSync(join(dir, '.crew', 'runs', result.runId, 'turns', `${who}-00.md`), 'utf8');
  assert.match(prompt('bruno'), /ana went first and wrote the split/);
  assert.match(prompt('cara'), /ana went first/);
  // What the opener wrote reaches them now, not a round later.
  assert.match(prompt('bruno'), /Inbox[^\n]*\n[^\n]*the design is in DESIGN\.md/);
  assert.match(prompt('cara'), /Your open tasks:\n- #\d+ document the guard/);
});

test('a message that asks for no work is answered once, not turned into a task', async () => {
  const dir = repo();
  const result = await runTeam({ repo: dir, goal: 'hola', config: crew('ana') });
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(turnsOf(dir, result.runId).turns, ['ana@0']);
  assert.equal(turnsOf(dir, result.runId).run?.status, 'done');
});

const ALWAYS = '0,1,2,3,4,5,6,7,8,9,10,11,12';
/** Who `from` wrote to, and what. */
const mailFrom = (result: Awaited<ReturnType<typeof runTeam>>, from: string) =>
  result.messages.filter((m) => m.from_name === from).map((m) => [m.to_name, m.body] as const);

test('peers take over what a member leaves when its calls keep failing, and continuing tries it again', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  // ana takes the goal; from its next turn on, its plan has run out.
  config.members[0].env = { FAKE_TAKE: '1', FAKE_FAILS: '1,2,3,4,5,6' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config });

  const { turns } = turnsOf(dir, result.runId);
  assert.deepEqual(turns.filter((t) => t.startsWith('ana')), ['ana@0', 'ana@1', 'ana@2'], 'two failed rounds, then it is left alone');
  assert.deepEqual(result.tasks.map((t) => [t.title, t.status]), [['add the retry guard', 'done']]);
  assert.ok(['bruno', 'cara'].includes(result.tasks[0].assignee ?? ''), 'a teammate did it');

  // Everyone hears why and what is free: the teammates in their mail, the human in the chat and the report.
  const notes = mailFrom(result, 'ana');
  assert.deepEqual(notes.map(([to]) => to), ['human', 'bruno', 'cara']);
  for (const [, body] of notes) assert.match(body, /You've hit your limit · resets 9pm.*#1 add the retry guard/);
  assert.match(readFileSync(result.reportPath, 'utf8'), /## Needs you\n\n- \*\*ana\*\*: cannot go on \(You've hit your limit/);

  config.members[0].env = {};
  const again = await runTeam({ repo: dir, goal: '', config, resume: { runId: result.runId, message: 'also log retries' } });
  assert.equal(again.failures.length, 0);
  assert.ok(turnsOf(dir, result.runId).turns.slice(turns.length).some((t) => t.startsWith('ana')), 'ana is called again');
});

test('in a lead run only the lead hears that a member is out, and hands its work to someone else', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[1].env = { FAKE_FAILS: ALWAYS };
  const result = await runTeam({ repo: dir, goal: 'write the guard, and its test once it exists', config, flow: 'lead', lead: 'ana' });

  // ana hears in round 3 and hands #1 on; the test, which waits for it, still waits until cara has done it.
  const { turns } = turnsOf(dir, result.runId);
  assert.deepEqual(turns.filter((t) => !t.startsWith('ana')), ['bruno@1', 'bruno@2', 'cara@4', 'cara@5']);
  assert.ok(!turns.includes('ana@4'), 'handed on at once: ana is not called again to find it still free');
  assert.deepEqual(mailFrom(result, 'bruno').map(([to]) => to), ['human', 'ana']);
  assert.deepEqual(result.tasks.map((t) => [t.title, t.assignee, t.result]), [
    ['write the guard', 'cara', 'cara did it'],
    ['test the guard', 'cara', 'cara did it'],
  ]);
});

test('a task handed to a member that is out stays with whoever wrote it', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[0].env = { FAKE_HEIR: 'bruno' };
  config.members[1].env = { FAKE_FAILS: ALWAYS };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.deepEqual(result.tasks.slice(2).map((t) => [t.title, t.assignee, t.status]), [['write the guard', 'ana', 'done']]);
});

test('when the lead itself is out, the rest go on as peers, with what you wrote to it too', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[0].env = { FAKE_FAILS: ALWAYS };
  const first = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.deepEqual(mailFrom(first, 'ana').map(([to]) => to), ['human', 'bruno', 'cara']);
  // A follow-up goes to the lead alone, who is still out.
  const again = await runTeam({ repo: dir, goal: '', config, resume: { runId: first.runId, message: 'also log retries' } });
  assert.deepEqual(again.tasks.map((t) => [t.title, t.status, t.assignee !== 'ana']), [
    ['add the retry guard', 'done', true],
    ['also log retries', 'done', true],
  ]);
});

test('a lead that runs out once the work is done ends the run and wakes nobody', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  // ana hands the work out, then runs out when it is time to review it.
  config.members[0].env = { FAKE_FAILS: '2,3,4,5,6' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.deepEqual(turnsOf(dir, result.runId).turns.sort(), ['ana@0', 'ana@2', 'ana@3', 'bruno@1', 'cara@1']);
  assert.deepEqual(mailFrom(result, 'ana').map(([to]) => to), ['human']);
});

test('what you write to a member that is out goes on the board, unless someone else got it too', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[0].env = { FAKE_FAILS: ALWAYS };
  // ana is out after round 1; you write while bruno works in round 2.
  config.members[1].env = { FAKE_YOU: '2' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.deepEqual(result.tasks.map((t) => [t.title, t.status, t.assignee !== 'ana']), [
    ['add the retry guard', 'done', true],
    ['also log retries', 'done', true],
  ]);
});

test('with the lead out, the rest are woken for work that is free, not for mail alone', { skip: process.platform === 'win32' }, async () => {
  const say = (...lines: string[]) => `printf '%s\\n' '\`\`\`crew' ${[...lines, 'done: ok'].map((l) => `'${l}'`).join(' ')} '\`\`\`'`;
  const run = (bruno: string) => {
    const members = [{ name: 'ana', provider: 'custom', command: 'exit 1' }, { name: 'bruno', provider: 'custom', command: bruno }];
    return runTeam({ repo: repo(), goal: 'x', config: { members, limits: { maxTurns: 6, timeoutSeconds: 30 } }, flow: 'lead', lead: 'ana' });
  };
  // bruno reads the news in one round and takes the task in the next, when only the board can wake it.
  const late = await run(`printf '%s' {prompt} | grep -q 'no new messages' && ${say('task claim 1', 'task done 1: ok')} || ${say()}`);
  assert.equal(late.tasks[0].status, 'done');
  // bruno closes it at once, then keeps writing to itself and to a lead that will not read it.
  const chatty = await run(say('task done 1: ok', 'msg ana: hi', 'msg bruno: hi'));
  assert.equal(chatty.rounds, 3, 'the board is clear, so the run ends');
});

test('failed rounds with a good call in between do not add up', async () => {
  const dir = repo();
  const config = crew('ana', 'bruno', 'cara');
  config.members[1].env = { FAKE_FAILS: '1,4' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config, flow: 'lead', lead: 'ana' });
  assert.equal(result.failures.length, 2);
  assert.deepEqual(result.tasks.map((t) => [t.assignee, t.status]), [['bruno', 'done'], ['cara', 'done'], ['bruno', 'done']]);
  assert.ok(!result.messages.some((m) => m.to_name === 'human'));
});

test('when nobody gets a call through, no task changes hands', async () => {
  const dir = repo();
  const config = { ...crew('ana', 'bruno', 'cara'), limits: { maxTurns: 3, timeoutSeconds: 30 } };
  // Everyone takes work, then the connection drops.
  for (const m of config.members) m.env = { FAKE_TAKE: '1', FAKE_FAILS: '1,2,3' };
  const result = await runTeam({ repo: dir, goal: 'add the retry guard', config });
  assert.deepEqual(result.tasks.map((t) => [t.assignee, t.status]).sort(), [['ana', 'open'], ['bruno', 'open'], ['cara', 'open']]);
  assert.deepEqual(result.messages, []);
  assert.equal(result.failures.length, 9, 'and everyone is still called in every round');
});
