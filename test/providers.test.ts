import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDERS, describeUsage, getProvider, parseOutput, type Permission } from '../src/providers.ts';
import { runTeam } from '../src/run.ts';

// The CLIs answer with their own JSON shape; the crew reads text, session and
// price from it, so one turn can continue the conversation and be accounted.

test('claude JSON becomes text, session and cost', () => {
  const stdout = JSON.stringify({
    result: 'done, guard added',
    session_id: 'f29d0da8',
    total_cost_usd: 0.7879925,
    usage: {
      input_tokens: 2,
      output_tokens: 43,
      cache_read_input_tokens: 82998,
      cache_creation_input_tokens: 2777,
    },
  });
  const parsed = parseOutput('claude', stdout);
  assert.equal(parsed.text, 'done, guard added');
  assert.equal(parsed.session, 'f29d0da8');
  assert.deepEqual(parsed.usage, { input: 2, output: 43, cacheRead: 82998, cacheWrite: 2777, costUsd: 0.7879925 });
});

test('agy JSON becomes text, session and tokens', () => {
  const stdout = JSON.stringify({
    conversation_id: '3451bae5',
    status: 'done',
    response: 'tests are green',
    usage: { input_tokens: 1200, output_tokens: 80, thinking_tokens: 10, cache_read_tokens: 400, total_tokens: 1690 },
  });
  const parsed = parseOutput('agy', stdout);
  assert.equal(parsed.text, 'tests are green');
  assert.equal(parsed.session, '3451bae5');
  assert.deepEqual(parsed.usage, { input: 1200, output: 80, cacheRead: 400, cacheWrite: 0, costUsd: null });
});

test('warnings before the JSON do not hide it', () => {
  const stdout = `warn: skill "x" not found\n${JSON.stringify({ conversation_id: 'c1', response: 'hi' })}`;
  const parsed = parseOutput('agy', stdout);
  assert.equal(parsed.text, 'hi');
  assert.equal(parsed.session, 'c1');
});

test('a provider that prints plain text keeps its reply', () => {
  const parsed = parseOutput('codex', 'plain answer\n```crew\ndone: ok\n```\n');
  assert.equal(parsed.text, 'plain answer\n```crew\ndone: ok\n```\n');
  assert.equal(parsed.session, null);
  assert.equal(parsed.usage, null);
});

test('broken JSON falls back to the raw output', () => {
  const parsed = parseOutput('claude', '{"result": "unterminated');
  assert.equal(parsed.text, '{"result": "unterminated');
  assert.equal(parsed.usage, null);
});

test('only claude and agy can resume a conversation', () => {
  assert.equal(getProvider('claude')?.resumable, true);
  assert.equal(getProvider('agy')?.resumable, true);
  assert.notEqual(getProvider('codex')?.resumable, true);
  assert.notEqual(getProvider('ollama')?.resumable, true);
});

test('resuming passes the session back to the CLI', () => {
  const claude = getProvider('claude')!.build('hello', { repo: '.', permission: 'edits', session: 'abc' });
  assert.deepEqual(claude.args.slice(0, 2), ['--resume', 'abc']);
  assert.ok(claude.args.includes('json'));

  const agy = getProvider('agy')!.build('hello', { repo: '.', permission: 'edits', session: 'c1' });
  assert.ok(agy.args.includes('--conversation'));
  assert.ok(agy.args.includes('c1'));

  const fresh = getProvider('claude')!.build('hello', { repo: '.', permission: 'edits' });
  assert.ok(!fresh.args.includes('--strict-mcp-config'), "the user's MCP servers ride along, as in every other CLI");
  assert.ok(getProvider('claude')!.build('hello', { repo: '.', permission: 'edits', mcp: false }).args.includes('--strict-mcp-config'));
  assert.ok(!fresh.args.includes('--resume'));
});

test('usage reads the same in the CLI and the report', () => {
  assert.equal(describeUsage({ input: 100, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 }), '$0.50 · 100 in / 5 out');
  assert.equal(
    describeUsage({ input: 2, output: 43, cacheRead: 82998, cacheWrite: 2777, costUsd: 1.2 }),
    '$1.20 · 85.8k in (83.0k cached) / 43 out',
  );
  assert.equal(describeUsage({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: null }), '10 in / 2 out');
  assert.equal(describeUsage(null), 'no usage reported');
});

test('effort reaches the CLI, after the session it continues', () => {
  const claude = getProvider('claude')!.build('hi', { repo: '.', permission: 'edits', session: 's1', effort: 'low' });
  assert.deepEqual(claude.args.slice(claude.args.indexOf('--effort'), claude.args.indexOf('--effort') + 2), ['--effort', 'low']);
  assert.ok(claude.args.indexOf('--resume') < claude.args.indexOf('--effort'));

  const agy = getProvider('agy')!.build('hi', { repo: '.', permission: 'edits', effort: 'none' });
  assert.ok(agy.args.includes('--effort'));
});

test('an effort the CLI does not know is refused before anything runs', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-effort-'));
  await assert.rejects(
    runTeam({
      repo,
      goal: 'typo',
      config: { members: [{ name: 'claude', provider: 'claude', effort: 'turbo' }] },
    }),
    /effort "turbo" is not one of low, medium, high, xhigh, max/,
  );
});

test('an agy turn blocked on a permission is a failure with its reason, not silence', () => {
  const out = JSON.stringify({ conversation_id: 'c1', response: '', usage: { input_tokens: 10, output_tokens: 2 }, denied_actions: [{ action: 'command', display_name: 'Bash' }] });
  const parsed = parseOutput('agy', out);
  assert.equal(parsed.text, '');
  assert.match(parsed.error ?? '', /needed Bash/);
  assert.equal(parseOutput('agy', JSON.stringify({ response: 'done', denied_actions: [{ display_name: 'Bash' }] })).error, undefined);
});

test('a prompt with $ signs reaches a custom command unchanged', () => {
  const prompt = "run $'\\n' and $$ and $& please";
  const inv = getProvider('custom')!.build(prompt, { command: 'printf %s {prompt} >/dev/null; echo after' } as never);
  const out = execFileSync('sh', ['-c', inv.cmd.replace('>/dev/null; echo after', '')], { encoding: 'utf8' });
  assert.equal(out, prompt);
});

test('a claude run that ended in an error still reports its cost and session', () => {
  const out = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's1', total_cost_usd: 0.4, usage: { input_tokens: 10, output_tokens: 2 } });
  const parsed = parseOutput('claude', out);
  assert.equal(parsed.session, 's1');
  assert.equal(parsed.usage?.costUsd, 0.4);
  assert.match(parsed.error ?? '', /error_max_turns/);
});

test('pretty-printed JSON after a log line is still read', () => {
  const out = 'Loaded cached credentials.\n{\n  "response": "hello"\n}';
  assert.equal(parseOutput('gemini', out).text, 'hello');
});

test('userSettings: false leaves out the user settings in Claude calls, and only then', () => {
  const claude = getProvider('claude')!;
  assert.ok(claude.build('go', { userSettings: false }).args.join(' ').includes('--setting-sources project,local'));
  assert.ok(!claude.build('go', {}).args.includes('--setting-sources'));
});

test('Mistral Vibe runs headless in the chosen folder, resumes its session and maps the permission', () => {
  const vibe = getProvider('mistral')!;
  const edits = vibe.build('go', { repo: '.', permission: 'edits', session: 's1', effort: 'low' }).args;
  assert.deepEqual(edits.slice(0, 4), ['--resume', 's1', '-p', 'go']);
  assert.ok(edits.includes('--trust'));
  assert.equal(edits[edits.indexOf('--approval-policy') + 1], 'accept-edits');
  assert.equal(edits[edits.indexOf('--thinking') + 1], 'low');
  const full = vibe.build('go', { repo: '.', permission: 'full' }).args;
  assert.equal(full[full.indexOf('--approval-policy') + 1], 'auto-approve');
  assert.ok(!full.includes('--resume'));
});

test('planning starts a CLI with its read-only option, and working never does', () => {
  const option: Record<string, string> = {
    claude: '--permission-mode plan',
    openrouter: '--permission-mode plan',
    agy: '"deny":["write_file(*)","command(*)","mcp(*)"]',
    codex: '--sandbox read-only -c approval_policy=never',
    gemini: '--approval-mode default --admin-policy',
    mistral: '--approval-policy ask',
    qwen: '--approval-mode plan',
    copilot: '--deny-tool=write,shell',
    grok: '--sandbox read-only',
    opencode: '--agent plan',
  };
  const args = (id: string, permission: Permission) => getProvider(id)!.build('go', { repo: '.', permission }).args;
  for (const [id, readOnly] of Object.entries(option)) {
    const read = args(id, 'read').join(' ');
    assert.ok(read.includes(readOnly), `${id}: ${read}`);
    assert.doesNotMatch(read, /accept-?edits|auto[_-]edit|yolo|skip-permissions|bypass|workspace-write|auto-approve|--allow-all( |$)/i, `${id} keeps nothing that lets it edit`);
    for (const permission of ['edits', 'full'] as const) assert.ok(!args(id, permission).join(' ').includes(readOnly), `${id} works with its own permission`);
  }
  // Droid only reads until it is told how far it may go.
  assert.ok(!args('droid', 'read').includes('--auto'));
  assert.equal(args('droid', 'edits')[args('droid', 'edits').indexOf('--auto') + 1], 'low');

  // Claude's plan mode alone lets a classifier approve shell commands, and a hook approve the plan and start editing.
  const claude = args('claude', 'read');
  assert.deepEqual(JSON.parse(claude[claude.indexOf('--settings') + 1]), { useAutoModeDuringPlan: false, permissions: { denyInsteadOfPrompting: true } });
  const agy = args('agy', 'read');
  assert.deepEqual(JSON.parse(agy[agy.indexOf('--settings') + 1]).permissions.deny, ['write_file(*)', 'command(*)', 'mcp(*)']);
});

test("Gemini's own plan mode is never used: headless it ends in YOLO, so a policy shuts the way into it", () => {
  const args = getProvider('gemini')!.build('go', { repo: '.', permission: 'read' }).args;
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'default');
  const policy = readFileSync(args[args.indexOf('--admin-policy') + 1], 'utf8');
  assert.match(policy, /decision = "deny"/);
  for (const tool of ['write_file', 'replace', 'run_shell_command', 'enter_plan_mode', 'exit_plan_mode']) assert.ok(policy.includes(`"${tool}"`), tool);
  // The tools of a server the user trusts run without asking, whatever they are called.
  assert.match(policy, /toolName = "\*"\nmcpName = "\*"\ndecision = "deny"/);
});

test('the CLIs crew cannot lock while planning are known, so the human can be told', () => {
  // Grok's sandbox exists on macOS and Linux only.
  const unlocked = PROVIDERS.filter((p) => !p.readOnly && p.id !== 'grok').map((p) => p.id);
  assert.deepEqual(unlocked, ['opencode', 'hermes', 'openclaw', 'kimi', 'crush', 'goose', 'amp', 'custom']);
});
