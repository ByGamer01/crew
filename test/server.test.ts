import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createUiServer, savedReply } from '../src/server.ts';

const PEER = [
  "printf '%s' {prompt} | grep -q 'first round'",
  "&& printf '%s\\n' '```crew' 'task add: write the guard' 'done: board written' '```'",
  "|| printf '%s\\n' '```crew' 'task claim 1' 'task done 1: guard written' 'msg ana #1: in src/pay.ts' 'done: closed it' '```'",
].join(' ');

async function until(fn: () => Promise<boolean>, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test('the window API drives a run to the end', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  writeFileSync(
    join(repo, 'crew.json'),
    JSON.stringify({
      members: [{ name: 'ana', provider: 'custom', command: PEER }],
      limits: { maxTurns: 2, timeoutSeconds: 30 },
    }),
  );

  const ui = await createUiServer({ repo, port: 0 });
  try {
    const empty = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.equal(empty.run, null);
    assert.equal(empty.config.members.length, 1);

    const started = await fetch(ui.url + '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'add the retry guard' }),
    });
    assert.equal(started.status, 202);

    const done = await until(async () => {
      const state = (await (await fetch(ui.url + '/api/state')).json()) as any;
      return state.run?.status === 'done';
    });
    assert.ok(done, 'the run should finish');

    const state = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.equal(state.run.tasks.length, 1);
    assert.equal(state.run.tasks[0].status, 'done');
    assert.equal(state.run.messages.length, 1);
    assert.equal(state.run.messages[0].task_id, 1);

    const fromAPage = await fetch(ui.url + '/api/runs', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: JSON.stringify({ goal: 'rm -rf' }),
    });
    assert.equal(fromAPage.status, 403);
    // An <img src> on a page sends no Origin, but the browser marks it cross-site.
    const fromAnImage = await fetch(ui.url + '/api/providers?refresh=1', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(fromAnImage.status, 403);

    const said = await fetch(ui.url + '/api/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'ana', body: 'keep the guard where it is' }),
    });
    assert.equal(said.status, 202);

    const reply = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.ok(reply.run.messages.some((m: any) => m.from_name === 'you' && m.body.includes('keep the guard')));

    const everyone = await fetch(ui.url + '/api/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'all', body: 'team: ship it' }),
    });
    assert.equal(everyone.status, 202);
    const group = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.ok(group.run.messages.some((m: any) => m.from_name === 'you' && m.to_name === 'ana' && m.body === 'team: ship it'));

    const wrong = await fetch(ui.url + '/api/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'nobody', body: 'hello' }),
    });
    assert.equal(wrong.status, 400);
  } finally {
    await ui.close();
  }
});

test('the app refuses to start a run without a goal or config', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-empty-'));
  const ui = await createUiServer({ repo, port: 0 });
  try {
    const noGoal = await fetch(ui.url + '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '  ' }),
    });
    assert.equal(noGoal.status, 400);

    const noConfig = await fetch(ui.url + '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'do something' }),
    });
    assert.equal(noConfig.status, 400);
    assert.match(((await noConfig.json()) as any).error, /crew\.json/);
  } finally {
    await ui.close();
  }
});

test('runs expose their mode and it can be switched live', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  writeFileSync(
    join(repo, 'crew.json'),
    JSON.stringify({
      members: [{ name: 'ana', provider: 'custom', command: PEER }],
      limits: { maxTurns: 1, timeoutSeconds: 30 },
    }),
  );

  const ui = await createUiServer({ repo, port: 0 });
  try {
    // A run started in plan mode says so in its state.
    const started = await fetch(ui.url + '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'plan the guard', mode: 'plan' }),
    });
    assert.equal(started.status, 202);

    const done = await until(async () => {
      const state = (await (await fetch(ui.url + '/api/state')).json()) as any;
      return state.run?.status === 'done';
    });
    assert.ok(done, 'the run should finish');
    const state = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.equal(state.run.mode, 'plan');

    // And the human can switch it without a new session.
    const switched = await fetch(ui.url + '/api/mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'work', run: state.run.id }),
    });
    assert.equal(switched.status, 200);
    const after = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.equal(after.run.mode, 'work');

    // Junk modes are refused.
    const bad = await fetch(ui.url + '/api/mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'vibes' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await ui.close();
  }
});

test('a run can take part of the crew, and refuses an empty pick', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-pick-'));
  const member = (name: string) => ({ name, provider: 'custom', command: PEER });
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [member('ana'), member('bruno')], limits: { maxTurns: 1, timeoutSeconds: 30 } }));
  const ui = await createUiServer({ repo, port: 0 });
  const post = (body: unknown) =>
    fetch(ui.url + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ goal: 'x', members: ['nobody'] })).status, 400);
    assert.equal((await post({ goal: 'add the guard', members: ['ana'] })).status, 202);
    const done = await until(async () => ((await (await fetch(ui.url + '/api/state')).json()) as any).run?.status === 'done');
    assert.ok(done, 'the run should finish');
    const state = (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.deepEqual(state.run.members.map((m: any) => m.name), ['ana']);
  } finally {
    await ui.close();
  }
});

test('a run can be led by one member, and a finished thread continues where it stopped', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-flow-'));
  const agent = `node ${join(import.meta.dirname, 'fake-agent.mjs')} {prompt}`;
  const member = (name: string) => ({ name, provider: 'custom', command: agent });
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [member('ana'), member('bruno'), member('cara')], limits: { maxTurns: 6, timeoutSeconds: 30 } }));
  const ui = await createUiServer({ repo, port: 0 });
  const post = (path: string, body: unknown) => fetch(ui.url + path, { method: 'POST', body: JSON.stringify(body) });
  const state = async () => (await (await fetch(ui.url + '/api/state')).json()) as any;
  try {
    assert.equal((await post('/api/runs', { goal: 'x', flow: 'lead', lead: 'zoe' })).status, 400);
    assert.equal((await post('/api/runs', { goal: 'add the guard', flow: 'lead', lead: 'ana' })).status, 202);
    assert.ok(await until(async () => (await state()).run?.status === 'done'));
    const led = await state();
    assert.equal(led.run.flow, 'lead');
    assert.equal(led.run.lead, 'ana');
    assert.match(led.run.ended_local, /^\d\d:\d\d$/, "the end time comes in the user's zone");
    const turns = led.run.turns.length;

    // Writing into a finished thread takes it up again: same run, the lead answers.
    const again = (await (await post('/api/say', { to: 'all', body: 'also log retries' })).json()) as any;
    assert.equal(again.continued, true);
    assert.ok(await until(async () => {
      const s = await state();
      return s.run.status === 'done' && s.run.turns.length > turns && !s.active;
    }));
    const after = await state();
    assert.equal(after.runs.length, 1, 'no new run was started');
    assert.ok(after.run.messages.some((m: any) => m.from_name === 'ana' && m.to_name === 'human'));
  } finally {
    await ui.close();
  }
});

test("a continued chat keeps each member's effort, unless its provider changed", async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-effort-'));
  const bin = mkdtempSync(join(tmpdir(), 'crew-stub-'));
  const log = join(bin, 'efforts.log');
  // openrouter runs the same claude binary, so one stub serves both providers.
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh\nfor a in "$@"; do prev_effort=$e; e=$a; [ "$prev_effort" = "--effort" ] && echo "$a" >> ${JSON.stringify(log)}; done\n[ -n "$(printf '%s' "$*" | grep -e '--effort')" ] || echo none >> ${JSON.stringify(log)}\necho '{"result":"\`\`\`crew\\ndone: ok\\n\`\`\`","session_id":"s","total_cost_usd":0,"usage":{}}'\n`,
    { mode: 0o755 },
  );
  const crew = (provider: string) =>
    writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [{ name: 'ana', provider }], limits: { maxTurns: 1, timeoutSeconds: 30 } }));
  crew('claude');
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  const ui = await createUiServer({ repo, port: 0 });
  const post = (path: string, body: unknown) => fetch(ui.url + path, { method: 'POST', body: JSON.stringify(body) });
  const idle = async () => {
    const s = (await (await fetch(ui.url + '/api/state')).json()) as any;
    return s.run?.status === 'done' && !s.active;
  };
  const efforts = () => readFileSync(log, 'utf8').trim().split('\n');
  try {
    assert.equal((await post('/api/runs', { goal: 'x', effort: { ana: 'low' } })).status, 202);
    assert.ok(await until(idle));
    const first = efforts().length;
    assert.deepEqual([...new Set(efforts())], ['low']);

    assert.equal((await post('/api/say', { to: 'all', body: 'more' })).status, 202);
    assert.ok(await until(async () => (await idle()) && efforts().length > first));
    assert.ok(efforts().slice(first).every((e) => e === 'low'), 'same provider: the run keeps its effort');

    const second = efforts().length;
    crew('openrouter');
    assert.equal((await post('/api/say', { to: 'all', body: 'again' })).status, 202);
    assert.ok(await until(async () => (await idle()) && efforts().length > second));
    assert.ok(efforts().slice(second).every((e) => e === 'none'), 'a new provider does not get the old level');
  } finally {
    await ui.close();
    process.env.PATH = previousPath;
  }
});

test('the window says why crew.json cannot be read, and stays quiet when there is none yet', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  const ui = await createUiServer({ repo, port: 0 });
  try {
    const state = async () => (await (await fetch(ui.url + '/api/state')).json()) as any;
    assert.equal((await state()).configError, null);

    writeFileSync(join(repo, 'crew.json'), '{ "members": [ }\n');
    const broken = await state();
    assert.equal(broken.config, null);
    assert.match(broken.configError, /^crew\.json: /);
    assert.doesNotMatch(broken.configError, /\n/, 'one line, even when the error quotes the file');
  } finally {
    await ui.close();
  }
});

test('the permission switch writes crew.json for the picked members only', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [{ name: 'claude', provider: 'claude' }, { name: 'agy', provider: 'agy' }] }));
  const ui = await createUiServer({ repo, port: 0 });
  const post = (path: string, body: unknown) => fetch(ui.url + path, { method: 'POST', body: JSON.stringify(body) });
  const members = () => JSON.parse(readFileSync(join(repo, 'crew.json'), 'utf8')).members;
  try {
    assert.equal((await post('/api/permission', { members: ['claude'], permission: 'full' })).status, 200);
    assert.deepEqual(members(), [{ name: 'claude', provider: 'claude', permission: 'full' }, { name: 'agy', provider: 'agy' }]);
    assert.equal((await post('/api/permission', { members: ['claude'], permission: 'edits' })).status, 200);
    assert.deepEqual(members()[0], { name: 'claude', provider: 'claude' });
    assert.equal((await post('/api/permission', { members: ['claude'], permission: 'root' })).status, 400);

    // A broken crew.json refuses a new seat with a reason, and is left as it was.
    writeFileSync(join(repo, 'crew.json'), '{ "members": [ }');
    const refused = await post('/api/members', { provider: 'claude' });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /^crew\.json: [^\n]+$/);
    assert.equal(readFileSync(join(repo, 'crew.json'), 'utf8'), '{ "members": [ }');
  } finally {
    await ui.close();
  }
});

test('the setup switch loads or leaves out the user\'s own CLI setup for the picked members', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [{ name: 'claude', provider: 'claude' }, { name: 'agy', provider: 'agy' }] }));
  const ui = await createUiServer({ repo, port: 0 });
  const post = (body: unknown) => fetch(ui.url + '/api/personal', { method: 'POST', body: JSON.stringify(body) });
  const members = () => JSON.parse(readFileSync(join(repo, 'crew.json'), 'utf8')).members;
  try {
    assert.equal((await post({ members: ['claude'], on: false })).status, 200);
    assert.deepEqual(members()[0], { name: 'claude', provider: 'claude', mcp: false, userSettings: false });
    assert.deepEqual(members()[1], { name: 'agy', provider: 'agy' });
    assert.equal((await post({ members: ['claude'], on: true })).status, 200);
    assert.deepEqual(members()[0], { name: 'claude', provider: 'claude' });
    assert.equal((await post({ members: ['claude'], on: 'yes' })).status, 400);
  } finally {
    await ui.close();
  }
});

test('a run from before the reply column still shows each answer, read from its transcript', () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-reply-'));
  const dir = join(repo, '.crew', 'runs', 'r1', 'turns');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ana-00.md'), '# ana · round 0\n\n## prompt\n\n~~~text\nhi\n~~~\n\n## reply\n\n~~~text\nHola, ¿qué tal?\n\n```crew\ndone: a greeting\n```\n~~~\n\n');
  assert.equal(savedReply(repo, 'r1', 'ana', 0), 'Hola, ¿qué tal?');
  assert.equal(savedReply(repo, 'r1', 'bob', 0), null);
});

test('POST /api/stop stops the active run and refuses when nothing is going', { skip: process.platform === 'win32' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-ui-stop-'));
  const log = join(repo, 'calls.log');
  const marker = join(repo, 'outlived');
  // One slow member: the stop lands while its call is in flight.
  const slow = `echo call >> ${log}; sleep 3; touch ${marker}; printf '%s\\n' '\`\`\`crew' 'done: late' '\`\`\`'`;
  writeFileSync(
    join(repo, 'crew.json'),
    JSON.stringify({ members: [{ name: 'ana', provider: 'custom', command: slow }], limits: { maxTurns: 5, timeoutSeconds: 30 } }),
  );
  const ui = await createUiServer({ repo, port: 0 });
  const post = (path: string, body: unknown = {}) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(ui.url + '/api/state')).json()) as any;
  try {
    assert.equal((await post('/api/stop')).status, 409, 'nothing is going');

    assert.equal((await post('/api/runs', { goal: 'add the guard' })).status, 202);
    const running = await until(async () => {
      const s = await state();
      return s.active && s.active.stopping === false && existsSync(log);
    });
    assert.ok(running, 'the run should be active, not stopping, with its call in flight');

    const stopped = await post('/api/stop');
    assert.equal(stopped.status, 202);
    assert.equal(((await stopped.json()) as any).stopping, true);

    const ended = await until(async () => {
      const s = await state();
      return s.run?.status === 'stopped' && !s.active;
    });
    assert.ok(ended, 'the run should end stopped');
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, 'no new call started after the stop');
    await sleep(3500);
    assert.ok(!existsSync(marker), 'the killed call took its tree down');

    assert.equal((await post('/api/stop')).status, 409, 'nothing is going again');
  } finally {
    await ui.close();
  }
});
