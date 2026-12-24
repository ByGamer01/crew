import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
  assert.ok(!result.messages.some((m) => m.body.includes('while planning')), 'nobody is warned about planning in a working run');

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
  assert.equal(result.rounds, 2, 'the first look, then the round that closed it');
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

// A fake `claude` on PATH: the real CLI is the only thing that reports a price,
// so a stub is how the accounting and resume path get exercised without quota.
function stubClaude(): { dir: string; args: string } {
  const dir = mkdtempSync(join(tmpdir(), 'crew-stub-'));
  const args = join(dir, 'args.log');
  const bin = join(dir, 'claude');
  const reply = JSON.stringify({
    result: '```crew\ntask add: stub work\ndone: one stub round\n```',
    session_id: 'sess-1',
    total_cost_usd: 0.6,
    usage: { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 },
  });
  // One line per call, prefixed so each invocation can be read on its own.
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '=== call\\n' >> ${JSON.stringify(args)}\nprintf '%s\\n' "$@" >> ${JSON.stringify(args)}\ncat <<'JSON'\n${reply}\nJSON\n`,
    { mode: 0o755 },
  );
  return { dir, args };
}

test('a resumable provider keeps its session and skips the rules it already has', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-resume-'));
  const { dir, args } = stubClaude();
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'keep the context',
      config: { members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
    });

    assert.equal(result.failures.length, 0);
    // Two calls: the kickoff and one working round, because the stub leaves an
    // open task on the board (a round exists to move the board).
    assert.equal(result.spend.calls, 2);
    assert.equal(result.spend.costUsd, 1.2);
    assert.equal(result.spend.cacheRead, 200);

    const calls = readFileSync(args, 'utf8')
      .split('=== call')
      .filter((chunk) => chunk.trim());
    assert.equal(calls.length, 2);
    assert.ok(!calls[0].includes('--resume'), 'the first call cannot resume anything');
    assert.ok(calls[1].includes('--resume'), 'the second call continues the conversation');
    assert.ok(calls[1].includes('sess-1'));

    const turns = readdirSync(join(repo, '.crew', 'runs', result.runId, 'turns')).sort();
    const first = readFileSync(join(repo, '.crew', 'runs', result.runId, 'turns', turns[0]), 'utf8');
    const second = readFileSync(join(repo, '.crew', 'runs', result.runId, 'turns', turns[1]), 'utf8');
    assert.match(first, /Protocol rules:/, 'the rules ride with the first prompt');
    assert.doesNotMatch(second, /Protocol rules:/, 'the session already has them');
  } finally {
    process.env.PATH = previousPath;
  }
});

test('the budget stops the run before it spends more', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-budget-'));
  const { dir } = stubClaude();
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'spend as little as possible',
      config: { members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 3, timeoutSeconds: 30 } },
      maxUsd: 0.5,
    });

    // One call at $0.60 already crosses the $0.50 cap: no second round.
    assert.equal(result.budgetHit, true);
    assert.equal(result.rounds, 1);
    assert.equal(result.spend.calls, 1);
    assert.equal(result.spend.costUsd, 0.6);

    const store = new Store(join(repo, '.crew', 'crew.db'));
    assert.equal(store.listMembers(result.runId)[0].turns, 1);
    store.close();

    const report = readFileSync(result.reportPath, 'utf8');
    assert.match(report, /budget \$0\.50/);
  } finally {
    process.env.PATH = previousPath;
  }
});

test('a run without a budget keeps going and reports what it cost', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-spend-'));
  const { dir } = stubClaude();
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'no cap',
      config: { members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
    });
    assert.equal(result.budgetHit, false);
    const report = readFileSync(result.reportPath, 'utf8');
    assert.match(report, /Cost `\$1\.20 · 220 in \(200 cached\) \/ 10 out` over 2 call\(s\)/);
  } finally {
    process.env.PATH = previousPath;
  }
});

test('a peer with nothing to do is not called, and costs nothing', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-idle-seat-'));
  const worker = "printf '%s' {prompt} | grep -q 'first round' && printf '%s\\n' '```crew' 'task add: the only task' 'done: took it' '```' || printf '%s\\n' '```crew' 'task done 1: done it' 'done: closed' '```'";
  const idle = "printf '%s\\n' '```crew' 'done: nothing for me' '```'";

  const result = await runTeam({
    repo,
    goal: 'one task, two seats',
    config: {
      members: [
        { name: 'worker', provider: 'custom', command: worker },
        { name: 'idle', provider: 'custom', command: idle },
      ],
      limits: { maxTurns: 2, timeoutSeconds: 30 },
    },
  });

  const store = new Store(join(repo, '.crew', 'crew.db'));
  const turns = new Map(store.listMembers(result.runId).map((m) => [m.name, m.turns]));
  store.close();
  assert.equal(turns.get('idle'), 1, 'the idle seat spoke once and was left alone after that');
  assert.equal(turns.get('worker'), 2);
  assert.equal(result.tasks[0].status, 'done');
});

test('the budget is priced before the call, so it is not overshot', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-noshoot-'));
  const { dir } = stubClaude(); // every call costs $0.60
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'stay under a dollar',
      config: { members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 4, timeoutSeconds: 30 } },
      maxUsd: 1,
    });

    // $0.60 + $0.60 would cross $1.00, so the second call never starts.
    assert.equal(result.spend.calls, 1);
    assert.equal(result.spend.costUsd, 0.6);
    assert.equal(result.budgetHit, true);
  } finally {
    process.env.PATH = previousPath;
  }
});

test('a budget with room lets the next round run', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-room-'));
  const { dir } = stubClaude();
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'room for two',
      config: { members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
      maxUsd: 1.3,
    });
    assert.equal(result.spend.calls, 2);
    assert.equal(result.budgetHit, false);
  } finally {
    process.env.PATH = previousPath;
  }
});

test('a plan-mode run proposes without owning anything', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-plan-'));
  // The fake answers the planning prompt: proposals only, no claims.
  const planner = "printf '%s' {prompt} | grep -q 'PLANNING' \
    && printf '%s\\n' '```crew' 'task add unowned: guard the endpoint' 'task add unowned: test the guard' 'msg bruno: your retry idea risks double-charging' 'done: proposed' '```' \
    || printf '%s\\n' '```crew' 'msg ana: agreed on the endpoint guard' 'done: reacted' '```'";
  const planners: Config = {
    members: [
      { name: 'ana', provider: 'custom', command: planner },
      { name: 'bruno', provider: 'custom', command: planner },
    ],
    limits: { maxTurns: 2, timeoutSeconds: 30 },
  };

  const result = await runTeam({ repo, goal: 'plan the retry guard', config: planners, mode: 'plan' });
  assert.equal(result.failures.length, 0);

  const store = new Store(join(repo, '.crew', 'crew.db'));
  const run = store.getRun(result.runId);
  store.close();
  assert.equal(run?.mode, 'plan');

  // Planning is analysis: proposals stay unowned and nothing is executed.
  assert.ok(result.tasks.length >= 2, 'both peers proposed work');
  assert.ok(result.tasks.every((t) => t.assignee === null), 'proposals belong to nobody');
  assert.ok(result.tasks.every((t) => t.status === 'open'), 'nothing is closed in plan mode');
  assert.ok(result.messages.some((m) => m.body.includes('retry idea') || m.body.includes('agreed')), 'peers debate in plan mode');

  // A custom command can do anything, so crew cannot lock it: it says so once for each member, not every
  // round, nor again when you go on with the chat.
  const told = (messages: typeof result.messages) =>
    messages.filter((m) => m.to_name === 'human' && m.body.includes('can still change files while planning')).map((m) => m.from_name).sort();
  assert.deepEqual(told(result.messages), ['ana', 'bruno']);
  const again = await runTeam({ repo, goal: '', config: planners, resume: { runId: result.runId, message: 'keep going' } });
  assert.ok(again.messages.length > result.messages.length, 'they went on');
  assert.deepEqual(told(again.messages), ['ana', 'bruno']);
});

/** A Claude stand-in, first on PATH in `run`: it logs how each call was started, then `body` answers with `say`. */
function loggingClaude(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-stub-'));
  const log = join(dir, 'calls.log');
  writeFileSync(
    join(dir, 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const [prompt] = args.splice(args.indexOf('-p') + 1, 1);
const me = process.env.CREW_MEMBER;
const answering = prompt.includes('is waiting for your answer');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ me, answering, prompt, args }) + '\\n');
// You, switching the mode while a call runs.
const switchTo = (mode) => require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(join(import.meta.dirname, '..', 'src', 'cli.ts'))}, 'mode', mode]);
const say = (...lines) => console.log(JSON.stringify({ result: ['\`\`\`crew', ...lines, '\`\`\`'].join('\\n'), session_id: 'main-' + me, total_cost_usd: 0, usage: {} }));
${body}
`,
    { mode: 0o755 },
  );
  const calls = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { me: string; answering: boolean; prompt: string; args: string[] });
  const run = async (options: Parameters<typeof runTeam>[0]) => {
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      return await runTeam(options);
    } finally {
      process.env.PATH = previousPath;
    }
  };
  return { run, calls };
}

/** What a call may do, by the options it was started with. */
const startedAs = (args: string[]) => (args.includes('--dangerously-skip-permissions') ? 'full' : args[args.indexOf('--permission-mode') + 1]);

test('a full member is locked while the run plans, and a live switch holds from the next round on', { skip: process.platform === 'win32' }, async () => {
  // You switch the mode while each call is running: plan, then work, then plan again.
  const { run, calls } = loggingClaude(`
switchTo(args.includes('plan') ? 'work' : 'plan');
say('task add unowned: more work', 'done: looked');
`);
  const result = await run({
    repo: mkdtempSync(join(tmpdir(), 'crew-lock-')),
    goal: 'plan it, then do it',
    config: { members: [{ name: 'claude', provider: 'claude', permission: 'full' }], limits: { maxTurns: 2, timeoutSeconds: 30 } },
    mode: 'plan',
  });
  assert.equal(result.failures.length, 0);
  assert.deepEqual(calls().map((c) => startedAs(c.args)), ['plan', 'full', 'plan']);
  assert.ok(calls()[1].args.includes('--resume'), 'its own permission comes back in the same conversation');
  assert.ok(!result.messages.some((m) => m.to_name === 'human'), 'a CLI that can be locked needs no warning');
});

test('a teammate asked while the run plans is locked too', { skip: process.platform === 'win32' }, async () => {
  const { run, calls } = loggingClaude(`
if (me === 'ana' && !answering && !prompt.includes('Answers to what you asked')) say('ask bruno: ready?', 'done: asked');
else say('done: looked');
`);
  await run({
    repo: mkdtempSync(join(tmpdir(), 'crew-lock-')),
    goal: 'talk it over',
    config: {
      members: [{ name: 'ana', provider: 'claude', permission: 'full' }, { name: 'bruno', provider: 'claude' }],
      limits: { maxTurns: 1, timeoutSeconds: 30 },
    },
    mode: 'plan',
  });
  assert.ok(calls().some((c) => c.answering), 'bruno answered ana');
  for (const call of calls()) assert.equal(startedAs(call.args), 'plan', call.me);
});

test('whoever asked hears that you switched to Plan while the answer came', { skip: process.platform === 'win32' }, async () => {
  const { run, calls } = loggingClaude(`
if (answering) switchTo('plan');
if (me === 'ana' && !prompt.includes('Answers to what you asked')) say('ask bruno: ready?', 'done: asked');
else say('done: looked');
`);
  await run({
    repo: mkdtempSync(join(tmpdir(), 'crew-lock-')),
    goal: 'do it',
    config: {
      members: [{ name: 'ana', provider: 'claude', permission: 'full' }, { name: 'bruno', provider: 'claude' }],
      limits: { maxTurns: 1, timeoutSeconds: 30 },
    },
  });
  const [asked, after] = calls().filter((c) => c.me === 'ana');
  assert.equal(startedAs(asked.args), 'full');
  assert.equal(startedAs(after.args), 'plan');
  assert.match(after.prompt, /Answers to what you asked[\s\S]*switched this run to PLANNING mode/);
});

test('an empty reply is a failed call, so the member is tried again instead of muted', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-empty-'));
  const result = await runTeam({
    repo,
    goal: 'one small thing',
    config: { members: [{ name: 'ana', provider: 'custom', command: 'true' }], limits: { maxTurns: 2, timeoutSeconds: 30 } },
  });
  assert.ok(result.failures.every((f) => f.error === 'replied with nothing'));
  // Round 0, then both rounds: the unclaimed goal keeps it called, never muted.
  assert.equal(result.failures.length, 3);
});

test('a member asked while its own turn runs answers in a fresh conversation', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-busy-'));
  const dir = mkdtempSync(join(tmpdir(), 'crew-stub-'));
  const log = join(dir, 'calls.log');
  // A Claude stand-in: ana asks bruno in round 1 while bruno's own round-1 call is still running.
  writeFileSync(
    join(dir, 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const me = process.env.CREW_MEMBER;
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '-';
const say = (result, session) => console.log(JSON.stringify({ result, session_id: session, total_cost_usd: 0, usage: {} }));
if (prompt.includes('is waiting for your answer')) {
  fs.appendFileSync(${JSON.stringify(log)}, me + ' answer resume=' + resume + '\\n');
  say('bruno says yes', 'answer-' + me);
} else if (prompt.includes('first round')) {
  say('\`\`\`crew\\ntask add: ' + me + ' work\\ndone: looked\\n\`\`\`', 'main-' + me);
} else if (me === 'ana' && !prompt.includes('Answers to what you asked')) {
  setTimeout(() => say('\`\`\`crew\\nask bruno: ready?\\ndone: asked\\n\`\`\`', 'main-ana'), 100);
} else {
  setTimeout(() => say('\`\`\`crew\\ndone: worked\\n\`\`\`', 'main-' + me), me === 'bruno' ? 1500 : 0);
}
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'talk while working',
      config: { members: [{ name: 'ana', provider: 'claude' }, { name: 'bruno', provider: 'claude' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
    });
    assert.equal(readFileSync(log, 'utf8').trim(), 'bruno answer resume=-', 'the answer did not reuse the busy session');
    const store = new Store(join(repo, '.crew', 'crew.db'));
    const bruno = store.listMembers(result.runId).find((m) => m.name === 'bruno');
    store.close();
    assert.equal(bruno?.session, 'main-bruno', "bruno's own conversation was not replaced by the answer's");
  } finally {
    process.env.PATH = previousPath;
  }
});

test('an answer before a member\'s first turn does not become its conversation', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-early-'));
  const dir = mkdtempSync(join(tmpdir(), 'crew-stub-'));
  const log = join(dir, 'calls.log');
  // ana leads and asks bruno before bruno has had a turn of its own.
  writeFileSync(
    join(dir, 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const me = process.env.CREW_MEMBER;
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '-';
const answering = prompt.includes('is waiting for your answer');
fs.appendFileSync(${JSON.stringify(log)}, [me, answering ? 'answer' : 'turn', 'resume=' + resume, prompt.includes('Protocol rules:') ? 'rules' : 'norules'].join(' ') + '\\n');
const say = (result, session) => console.log(JSON.stringify({ result, session_id: session, total_cost_usd: 0, usage: {} }));
if (answering) say('yes', 'answer-' + me);
else if (me === 'ana' && prompt.includes('first round') && !prompt.includes('Answers to what you asked')) say('\`\`\`crew\\nask bruno: ready?\\ndone: asked\\n\`\`\`', 'main-ana');
else if (me === 'ana' && prompt.includes('Answers to what you asked')) say('\`\`\`crew\\ntask add for bruno: do it\\ndone: handed\\n\`\`\`', 'main-ana');
else say('\`\`\`crew\\ndone: worked\\n\`\`\`', 'main-' + me);
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    await runTeam({
      repo,
      goal: 'ask early',
      config: { members: [{ name: 'ana', provider: 'claude' }, { name: 'bruno', provider: 'claude' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
      flow: 'lead',
      lead: 'ana',
    });
    const bruno = readFileSync(log, 'utf8').trim().split('\n').filter((l) => l.startsWith('bruno '));
    assert.deepEqual(bruno, ['bruno answer resume=- norules', 'bruno turn resume=- rules'], "bruno's first turn starts its own conversation, with the rules");
  } finally {
    process.env.PATH = previousPath;
  }
});

test('one failed call among good ones does not mark the run failed', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-flaky-'));
  const counter = join(repo, 'calls');
  // Fails its first call, then works: a timeout or a hiccup, not a failed run.
  const command = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; [ "$n" = 0 ] && exit 1; printf '%s\\n' '\`\`\`crew' 'task add: x' 'done: ok' '\`\`\`'`;
  const result = await runTeam({
    repo,
    goal: 'flaky',
    config: { members: [{ name: 'ana', provider: 'custom', command }], limits: { maxTurns: 2, timeoutSeconds: 30 } },
  });
  assert.equal(result.failures.length, 1);
  const store = new Store(join(repo, '.crew', 'crew.db'));
  assert.equal(store.getRun(result.runId)?.status, 'done');
  store.close();
});

test('peers of one round cannot cross the budget together', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-together-'));
  const { dir } = stubClaude(); // every call costs $0.60
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  try {
    const result = await runTeam({
      repo,
      goal: 'three at once',
      config: {
        members: ['a', 'b', 'c'].map((name) => ({ name, provider: 'claude' })),
        limits: { maxTurns: 2, timeoutSeconds: 30 },
      },
      maxUsd: 2.5,
    });
    // Round 0: three unpriced calls, $1.80. Round 1: each expects $0.60 and $2.50 holds
    // only one more; checked one by one before any paid, all three would have run.
    assert.equal(result.spend.calls, 4);
    assert.ok((result.spend.costUsd ?? 0) <= 2.5, `spent ${result.spend.costUsd}`);
  } finally {
    process.env.PATH = previousPath;
  }
});

test('peers that add and close in the same block close their own task, not a guessed id', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ownclose-'));
  // Both add and close at once, as two real peers did; a guessed "#1" would be one member's only.
  const command = `printf '%s\\n' '\`\`\`crew' "task add: $CREW_MEMBER part" "task done: $CREW_MEMBER did it" 'done: ok' '\`\`\`'`;
  const result = await runTeam({
    repo,
    goal: 'split it',
    config: { members: [{ name: 'ana', provider: 'custom', command }, { name: 'bruno', provider: 'custom', command }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
  });
  assert.deepEqual(result.tasks.map((t) => [t.title, t.assignee, t.status, t.result]).sort(), [
    ['ana part', 'ana', 'done', 'ana did it'],
    ['bruno part', 'bruno', 'done', 'bruno did it'],
  ]);
});

test('a dropped task is news for whoever was working it', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-drop-'));
  const store = new Store(join(repo, '.crew', 'crew.db'));
  store.close();
  // ana hands a task to bruno, then drops it in the same block: bruno must hear.
  const ana = `printf '%s\\n' '\`\`\`crew' 'task add for bruno: write it' 'task drop #1: not needed after all' 'done: ok' '\`\`\`'`;
  const result = await runTeam({
    repo,
    goal: 'drop it',
    config: { members: [{ name: 'ana', provider: 'custom', command: ana }, { name: 'bruno', provider: 'custom', command: 'true' }], limits: { maxTurns: 1, timeoutSeconds: 30 } },
    flow: 'lead',
    lead: 'ana',
  });
  const dropped = result.tasks.find((t) => t.title === 'write it');
  assert.match(dropped?.result ?? '', /dropped by ana/);
  const after = new Store(join(repo, '.crew', 'crew.db'));
  assert.ok(after.messages(result.runId).some((m) => m.to_name === 'bruno' && /dropped #/.test(m.body)));
  after.close();
});

test('the report marks a dropped task apart and keeps git status columns', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-report-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '-A');
  git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'init');
  // Edits a tracked file, adds a task, then drops it as a duplicate.
  const command = `printf 'two\\n' >> a.txt; printf '%s\\n' '\`\`\`crew' 'task add unowned: a duplicate' 'task drop #1: duplicate' 'done: ok' '\`\`\`'`;
  const result = await runTeam({ repo, goal: 'drop it', config: { members: [{ name: 'ana', provider: 'custom', command }], limits: { maxTurns: 1, timeoutSeconds: 30 } } });
  const report = readFileSync(result.reportPath, 'utf8');
  assert.match(report, /- \[-\] #1 nobody: a duplicate/);
  assert.match(report, /^ M a\.txt$/m, 'the leading space of a modified file is kept');
});

test('stopping the run kills the call in flight, ends it stopped and starts no new call', { skip: process.platform === 'win32' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-stoprun-'));
  const log = join(repo, 'calls.log');
  const marker = join(repo, 'outlived');
  // ana answers at once and leaves work on the board; bruno is slow, so the stop lands mid-call.
  const ana = `echo ana >> ${log}; printf '%s\\n' '\`\`\`crew' 'task add: write the guard' 'done: board written' '\`\`\`'`;
  const bruno = `echo bruno >> ${log}; sleep 3; touch ${marker}; printf '%s\\n' '\`\`\`crew' 'done: late' '\`\`\`'`;
  const controller = new AbortController();
  const pending = runTeam({
    repo,
    goal: 'add the guard',
    config: {
      members: [
        { name: 'ana', provider: 'custom', command: ana },
        { name: 'bruno', provider: 'custom', command: bruno },
      ],
      limits: { maxTurns: 5, timeoutSeconds: 30 },
    },
    signal: controller.signal,
  });
  // Wait until bruno's call is the one in flight, then stop.
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    if (existsSync(log) && readFileSync(log, 'utf8').trim().split('\n').length >= 2) break;
    await sleep(50);
  }
  controller.abort();
  const result = await pending;

  assert.equal(result.stopped, true);
  assert.equal(result.failures.length, 0, 'a stopped call is not a failed member');
  // Rounds and open work were left, yet no new call started after the stop.
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2);
  await sleep(3500);
  assert.ok(!existsSync(marker), 'the killed call took its whole tree down');

  const store = new Store(join(repo, '.crew', 'crew.db'));
  assert.equal(store.getRun(result.runId)?.status, 'stopped');
  assert.equal(store.listMembers(result.runId).find((m) => m.name === 'bruno')?.turns, 0, 'the killed call records no turn');
  store.close();
  assert.match(readFileSync(result.reportPath, 'utf8'), /Stopped on request/);
});

test('a run whose signal is already aborted starts no call and ends stopped', { skip: process.platform === 'win32' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-stopearly-'));
  const marker = join(repo, 'ran');
  const controller = new AbortController();
  controller.abort();
  const result = await runTeam({
    repo,
    goal: 'never starts',
    config: { members: [{ name: 'ana', provider: 'custom', command: `touch ${marker}` }], limits: { maxTurns: 3, timeoutSeconds: 30 } },
    signal: controller.signal,
  });
  assert.equal(result.stopped, true);
  assert.ok(!existsSync(marker), 'no call was spawned');
  const store = new Store(join(repo, '.crew', 'crew.db'));
  assert.equal(store.getRun(result.runId)?.status, 'stopped');
  store.close();
});
