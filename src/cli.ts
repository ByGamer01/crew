#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Store, blockerOf, isDropped, type RunMode } from './db.ts';
import { allProviders, describeUsage, getProvider, installed, which } from './providers.ts';
import { authStatus, authStatuses, ollamaModels, signOut, type ProviderAuth } from './auth.ts';
import { guessCheck, loadConfig, resolveFlow, runConfig, type Config } from './config.ts';
import { dryRunPrompts } from './prompt.ts';
import { runTeam } from './run.ts';
import { startUi } from './server.ts';
import { serveMcp } from './mcp.ts';
import { ensureCrewIgnored, landBranches, removeWorktrees } from './worktrees.ts';
import { bold, cyan, dim, fail, green, heading, line, ok, warn } from './ui.ts';

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;
  } catch {
    return '0.0.0';
  }
})();

const HELP = `${bold('crew')} ${VERSION} — a crew of local coding agents. Shared board and mailbox; as peers, under a lead, or as a relay

${bold('Usage')}
  crew init [--force]            write crew.json from the agents installed here
  crew doctor                    which agent CLIs are here, and who they are signed in as
  crew login <provider>          sign a CLI in (claude, agy, codex)
  crew logout <provider>         sign it out
  crew up "<goal>" [options]     run the team on a goal
  crew status [run-id]           board, members and mail of a run
  crew report [run-id]           print the final report
  crew log <run-id> [member]     print the stored turns
  crew land [run-id] [--clean]   merge each member's branch into this checkout
  crew say <member> "<text>"     message a peer mid-run, read on its next turn
  crew continue "<text>"         take a finished run up again: same board, same agent sessions
  crew mode <plan|work> [run-id] switch a run between planning and working
  crew mcp                       serve the board and mailbox over MCP (stdio)
  crew ui [folder]               open the app: one chat with the whole crew (native window)
  crew desktop [folder]          same as crew ui

${bold('up options')}
  --turns <n>       rounds before the team stops (default 4, or limits.maxTurns)
  --timeout <s>     seconds per agent call (default 900)
  --budget <usd>    stop the run when the agents have spent this much (default: no cap)
  --mode <m>        start the run in plan (propose and debate) or work (claim and execute) mode (default work)
  --lead <member>   one member plans, hands the work out and reviews what comes back
  --relay [a,b,c]   the members work one after the other, each handing over to the next
                    (default order: crew.json)
  --dry-run         print the prompts and exit, calling nothing
  --yes             skip the confirmation
  --worktrees       give every member its own worktree and branch

${bold('Examples')}
  crew init
  crew up "Add rate limiting to the API and a test for it"
  crew up "Fix the failing tests" --turns 2 --yes
  crew up "Rebuild the auth flow" --mode plan
  crew up "Add rate limiting" --lead claude
  crew up "Ship the export" --relay claude,gemini,codex
  crew continue "Also log every retry"
  crew mode work
  crew status

The team works in the current directory. Everything is stored in .crew/.
`;

/** Flags that take the next token as their value; every other flag is boolean. */
const VALUE_FLAGS = new Set(['turns', 'timeout', 'port', 'run', 'budget', 'mode', 'lead', 'relay', 'to']);

function args(argv: string[]) {
  const rest: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=');
      if (inline !== undefined) flags[key] = inline;
      // `--relay` takes an optional order: only a list of names is one, not the goal after it.
      else if (key === 'relay' && !/^[a-z0-9_-]+(,[a-z0-9_-]+)*$/i.test(argv[i + 1] ?? '')) flags[key] = true;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && VALUE_FLAGS.has(key)) flags[key] = argv[++i];
      else flags[key] = true;
    } else {
      rest.push(arg);
    }
  }
  return { rest, flags };
}

const repo = process.cwd();

async function cmdInit(force: boolean) {
  const path = join(repo, 'crew.json');
  if (existsSync(path) && !force) {
    fail('crew.json already exists (use --force to overwrite)');
    process.exit(1);
  }
  const available = allProviders().filter((p) => p.id !== 'custom' && which(p.bin)).map((p) => p.id);
  if (!available.length) {
    fail('no agent CLI found on PATH. Install one of: ' + allProviders().map((p) => p.bin).filter(Boolean).join(', '));
    process.exit(1);
  }
  // A seat that cannot answer costs every round a failed call: leave out what says it is signed out,
  // and Ollama without a model, since `ollama run` would download one mid-run.
  const auth = new Map((await authStatuses()).map((a) => [a.id, a]));
  const left: string[] = [];
  const members: Config['members'] = [];
  for (const id of available) {
    if (members.length === 3) break;
    if (auth.get(id)?.signedIn === false) {
      left.push(`${id} (${auth.get(id)?.note ?? `not signed in: crew login ${id}`})`);
      continue;
    }
    // Pinned to a model it has: the default would be downloaded on first use.
    if (id === 'ollama') {
      members.push({ name: id, provider: id, model: (await ollamaModels())[0] });
      continue;
    }
    members.push({ name: id, provider: id });
  }
  if (!members.length) {
    fail(`no agent CLI here can answer yet: ${left.join(', ')}`);
    process.exit(1);
  }
  const check = guessCheck(repo);
  const config: Config = {
    members,
    ...(check ? { check } : {}),
    limits: { maxTurns: 4, timeoutSeconds: 900, maxUsd: 5 },
  };
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');

  ensureCrewIgnored(repo);
  ok(`crew.json written with ${members.map((m) => m.name).join(', ')}${check ? `; crew runs \`${check}\` after closed tasks` : ''}`);
  if (left.length) line(dim(`left out: ${left.join(', ')}`));
  line(dim('Edit it to rename members, add roles or pin a model, then run `crew up "<goal>"`.'));
}


/** Who each CLI says it is; the account is the CLI's, never a copy crew keeps. */
function authLabel(auth: ProviderAuth) {
  if (!auth.installed) return 'not installed';
  // The CLI's own words say how to fix it (a key to set, a model to pull).
  if (auth.signedIn === false) return auth.note ?? 'not signed in';
  if (auth.signedIn === null) return auth.note ?? 'signed in: unknown';
  return [`signed in ${auth.account ?? ''}`.trim(), auth.plan, auth.note].filter(Boolean).join(' · ');
}

async function cmdDoctor() {
  heading('Agents');
  const statuses = await authStatuses(true);
  for (const auth of statuses) {
    // A tick means ready to answer, not just installed.
    const mark = !auth.installed ? dim('·') : auth.signedIn === false ? cyan('!') : green('✓');
    const detail = auth.installed ? authLabel(auth) : `not installed${auth.install ? ` · ${auth.install}` : ''}`;
    line(`  ${mark} ${auth.id.padEnd(10)} ${dim(auth.version ?? '')} ${dim(`· ${detail}`)}`);
  }
  heading('Config');
  const path = join(repo, 'crew.json');
  if (!existsSync(path)) {
    warn('no crew.json here; run `crew init`');
    return;
  }
  const config = loadConfig(repo);
  line(`  ${config.members.length} members${config.flow === 'lead' ? `, lead: ${config.lead ?? config.members[0].name}` : config.flow === 'relay' ? ', as a relay' : ', as peers'}`);
  for (const member of config.members) {
    const ready = statuses.find((a) => a.id === member.provider);
    const mark = !installed(member.provider) ? cyan('?') : ready?.signedIn === false ? cyan('!') : green('✓');
    line(`  ${mark} ${member.name.padEnd(10)} ${member.provider}${member.model ? ` · ${member.model}` : ''}${member.effort ? ` · effort ${member.effort}` : ''}${member.role ? ` · ${member.role}` : ''}`);
  }
  // Caveman shrinks what an agent reads before the model sees it; it wraps the
  // CLIs crew already calls, so there is nothing for crew to reimplement.
  if (which('caveman')) {
    line(dim('  caveman is installed: your agents already shrink their own tool output before the model reads it.'));
  }
}

async function cmdLogin(provider?: string) {
  const known = allProviders().filter((p) => p.id !== 'custom').map((p) => p.id);
  if (!provider) {
    heading('Providers');
    for (const auth of await authStatuses()) {
      const mark = auth.signedIn === true ? green('✓') : auth.installed ? cyan('·') : dim('·');
      line(`  ${mark} ${auth.id.padEnd(10)} ${authLabel(auth)}`);
    }
    line(dim('\nSign one in with `crew login <provider>`, e.g. crew login claude.'));
    return;
  }
  if (!known.includes(provider)) {
    fail(`unknown provider "${provider}": pick one of ${known.join(', ')}`);
    process.exit(1);
  }
  const command = getProvider(provider)?.login;
  if (!command || !which(getProvider(provider)!.bin)) {
    fail(`${provider} has no sign-in crew can drive here`);
    line(dim('Install the CLI first, then run `crew doctor`.'));
    process.exit(1);
  }
  heading(`Signing in ${provider}`);
  line(dim('The browser opens and the CLI asks for the code. Nothing leaves this machine.'));
  // stdio inherited: the sign-in prompt belongs to the user's terminal.
  spawnSync(command.cmd, command.args, { stdio: 'inherit', shell: command.shell ?? false });
  const auth = await authStatus(provider);
  if (auth.signedIn === true) ok(`signed in ${auth.account ?? ''} ${auth.plan ? `(${auth.plan})` : ''}`.trim());
  else warn(`still not signed in${auth.note ? `: ${auth.note}` : ''}`);
}

async function cmdLogout(provider?: string) {
  if (!provider) {
    fail('usage: crew logout <provider>');
    process.exit(1);
  }
  const known = getProvider(provider);
  if (!known?.logout || !which(known.bin)) {
    fail(`crew cannot sign ${provider} out here`);
    process.exit(1);
  }
  const auth = await signOut(provider);
  if (auth.signedIn === false) ok(`signed out of ${provider}`);
  else warn(`${provider} still reports a session${auth.account ? ` (${auth.account})` : ''}`);
}

async function cmdUp(goal: string, flags: Record<string, string | boolean>) {
  if (!goal) {
    fail('a goal is required: crew up "<goal>"');
    process.exit(1);
  }
  let config = loadConfig(repo);
  const dry = flags['dry-run'] === true;
  const mode = parseMode(flags.mode, 'work');
  const lead = typeof flags.lead === 'string' ? flags.lead : undefined;
  const flow = lead ? 'lead' : flags.relay !== undefined ? 'relay' : undefined;
  if (typeof flags.relay === 'string') {
    // The relay runs in the order given; anyone left out sits this run out.
    const order = flags.relay.split(',').map((name) => name.trim()).filter(Boolean);
    const unknown = order.filter((name) => !config.members.some((m) => m.name === name));
    if (unknown.length) {
      fail(`not in crew.json: ${unknown.join(', ')}`);
      process.exit(1);
    }
    config = { ...config, members: order.map((name) => config.members.find((m) => m.name === name)!) };
  }
  let resolved: ReturnType<typeof resolveFlow>;
  try {
    resolved = resolveFlow(config, flow, lead);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (dry) {
    const prompts = dryRunPrompts({ repo, goal, config, mode, flow: resolved.flow, lead: resolved.lead ?? undefined });
    const out = [['first round', prompts.kickoff], ['a working round', prompts.round]]
      .map(([title, body]) => `# ${title}\n\n~~~text\n${body}\n~~~\n`)
      .join('\n');
    const dir = join(repo, '.crew');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'prompts.md');
    writeFileSync(path, out);
    ok(`prompts written to ${path}`);
    line(dim('Nothing was called and no quota was used.'));
    return;
  }

  const missing = config.members.filter((m) => m.provider !== 'custom' && !installed(m.provider));
  if (missing.length) {
    fail(`these members cannot run here: ${missing.map((m) => `${m.name} (${m.provider})`).join(', ')}`);
    process.exit(1);
  }

  if (flags.yes !== true) {
    heading('Team');
    line(`  goal: ${goal}`);
    for (const m of config.members) line(`  · ${m.name} — ${m.provider}${m.model ? ` (${m.model})` : ''}${m.permission ? ` · ${m.permission}` : ''}`);
    line(
      dim(
        resolved.flow === 'lead'
          ? `  ${resolved.lead} leads: it hands the work out and reviews what comes back`
          : resolved.flow === 'relay'
            ? `  relay: ${config.members.map((m) => m.name).join(' → ')}`
            : '  all peers: nobody assigns work, they claim it from the board',
      ),
    );
    if (config.check) line(dim(`  check: crew runs \`${config.check}\` after rounds that close tasks`));
    line(dim('\nThis runs real agents in this folder and spends real quota.'));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Continue? [y/N] ');
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      warn('cancelled');
      return;
    }
  }

  const result = await runWithStop({
    repo,
    goal,
    config,
    maxTurns: number(flags.turns),
    timeoutSeconds: number(flags.timeout),
    worktrees: flags.worktrees === true ? true : undefined,
    maxUsd: number(flags.budget),
    mode,
    flow: resolved.flow,
    lead: resolved.lead ?? undefined,
  });
  summarize(result);
}

/** A finished run taken up again with one more message from you. */
async function cmdContinue(text: string, flags: Record<string, string | boolean>) {
  if (!text) {
    fail('usage: crew continue "<message>" [--run <id>] [--to <member>]');
    process.exit(1);
  }
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, flags.run ? String(flags.run) : undefined);
  if (!run) process.exit(1);
  const rows = store.listMembers(run.id);
  const members = rows.map((m) => m.name);
  store.close();
  if (run.status === 'running') {
    fail(`run ${run.id} is still going: use crew say to write into it`);
    process.exit(1);
  }
  const to = typeof flags.to === 'string' ? flags.to : undefined;
  if (to && !members.includes(to)) {
    fail(`"${to}" is not in run ${run.id}`);
    process.exit(1);
  }
  const config = loadConfig(repo);
  const result = await runWithStop({
    repo,
    goal: run.goal,
    // The run's own order, which is a relay's order, not crew.json's.
    config: runConfig(config, rows),
    maxTurns: number(flags.turns),
    timeoutSeconds: number(flags.timeout),
    maxUsd: number(flags.budget),
    resume: { runId: run.id, message: text, to },
  });
  summarize(result);
}

/** Runs the team with Ctrl-C wired to the stop signal: a stopped run ends `stopped`, not killed mid-call. */
async function runWithStop(options: Parameters<typeof runTeam>[0]) {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);
  try {
    return await runTeam({ ...options, signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

function summarize(result: Awaited<ReturnType<typeof runTeam>>) {
  heading(result.stopped ? 'Run stopped' : 'Run finished');
  line(`  run:    ${result.runId}`);
  line(`  report: ${result.reportPath}`);
  if (result.stopped) line('  status: stopped on request; the calls in flight were killed');
  const done = result.tasks.filter((t) => t.status === 'done').length;
  line(`  tasks:  ${done}/${result.tasks.length} closed · ${result.rounds} round(s)`);
  line(`  mail:   ${result.messages.length} messages`);
  if (result.spend.calls) {
    const usage = { input: result.spend.input, output: result.spend.output, cacheRead: result.spend.cacheRead, cacheWrite: result.spend.cacheWrite, costUsd: result.spend.costUsd };
    line(`  spend:  ${describeUsage(usage)} over ${result.spend.calls} call(s)`);
  }
  if (result.check) {
    const text = `check:  \`${result.check.command}\` ${result.check.passed ? 'passed' : 'failed'} after ${result.check.after}`;
    if (result.check.passed) line(`  ${text}`);
    else warn(text);
  }
  if (result.budgetHit) {
    // With the board empty, what the budget skipped was a last review or reply, not work.
    const open = result.tasks.filter((t) => t.status !== 'done').length;
    warn(open ? `the run stopped on the budget with ${open} task(s) still open` : 'the board is done; the budget skipped the last review');
  }
  if (result.failures.length) {
    warn(`${result.failures.length} failed call(s)`);
    for (const f of result.failures) line(`  ${f.member}: ${f.error}`);
  }
}

async function cmdDesktop(folder?: string) {
  const target = folder ? resolve(folder) : process.cwd();
  // The native GPUI window; it starts this CLI's `serve` itself.
  const exe = process.platform === 'win32' ? '.exe' : '';
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'target', 'release', `crew-desktop${exe}`);
  const debugBin = bin.replace(`target${sep}release${sep}`, `target${sep}debug${sep}`);
  const shell = [bin, debugBin].find((p) => existsSync(p));
  if (!shell) {
    fail([
      'the native desktop shell is not built yet. Run:',
      '  cargo build --release --manifest-path desktop/Cargo.toml',
    ].join('\n'));
    process.exit(1);
  }
  const child = spawn(shell, [target], { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
}

function number(value: string | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (typeof value !== 'string' || !Number.isFinite(n) || n < 0) {
    fail(`not a number: ${value}`);
    process.exit(1);
  }
  return n;
}

function parseMode(value: unknown, fallback: RunMode): RunMode {
  if (value === undefined || value === true || value === '') return fallback;
  if (value === 'plan' || value === 'work') return value;
  fail(`unknown mode "${value}": use plan or work`);
  process.exit(1);
}

function cmdMode(mode: string | undefined, runId?: string) {
  const parsed = parseMode(mode, 'plan');
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, runId);
  if (!run) process.exit(1);
  store.setRunMode(run.id, parsed);
  store.close();
  ok(`${run.id} is now in ${parsed} mode`);
  if (run.status === 'running') line(dim('the next round picks it up in the same peer conversations'));
  else warn('that run is not active: the mode applies when it runs again');
}

function cmdSay(who: string | undefined, text: string, runId?: string) {
  if (!who || !text) {
    fail('usage: crew say <member> "<message>" [--run <id>]');
    process.exit(1);
  }
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, runId);
  if (!run) process.exit(1);
  if (!store.listMembers(run.id).some((m) => m.name === who)) {
    fail(`"${who}" is not in run ${run.id}`);
    process.exit(1);
  }
  store.say(run.id, [who], text);
  store.close();
  ok(`message for ${who} queued in ${run.id}`);
  if (run.status !== 'running') warn('that run is closed, so nobody will read it: crew continue takes it up again');
}

function cmdLand(runId: string | undefined, flags: Record<string, string | boolean>) {
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, runId);
  if (!run) process.exit(1);
  const worktrees = store.listWorktrees(run.id);
  store.close();
  if (!worktrees.length) {
    warn(`run ${run.id} has no worktrees: the peers worked in this folder`);
    return;
  }
  heading(`Landing ${worktrees.length} branch(es) into the current checkout`);
  const results = landBranches(repo, worktrees);
  for (const result of results) {
    if (result.ok) ok(`${result.branch}`);
    else fail(`${result.branch}: ${result.error}`);
  }
  const merged = results.filter((r) => r.ok).map((r) => worktrees.find((w) => w.branch === r.branch)).filter(Boolean);
  if (flags.clean === true && merged.length) {
    removeWorktrees(repo, merged as typeof worktrees);
    ok(`removed ${merged.length} worktree(s)`);
  }
  if (results.some((r) => !r.ok)) {
    warn('some branches did not land; fix the conflicts and run `crew land` again');
  }
}

function openStore(): Store | null {
  const path = join(repo, '.crew', 'crew.db');
  if (!existsSync(path)) {
    fail('no runs here yet; run `crew up "<goal>"` first');
    return null;
  }
  return new Store(path);
}

function resolveRun(store: Store, id?: string) {
  const run = id ? store.getRun(id) : store.latestRun();
  if (!run) fail(`run ${id ?? '(latest)'} not found`);
  return run;
}

function cmdStatus(id?: string) {
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, id);
  if (!run) process.exit(1);

  heading(`Run ${run.id}`);
  line(`  ${run.goal}`);
  line(`  status: ${run.status} · started ${run.started_at}${run.ended_at ? ` · ended ${run.ended_at}` : ''}`);
  if (run.flow === 'lead') line(`  flow:   ${run.lead} leads`);
  else if (run.flow === 'relay') line(`  flow:   relay, ${store.listMembers(run.id).map((m) => m.name).join(' → ')}`);
  if (run.check_passed !== null) line(`  check:  ${run.check_passed ? 'passed' : 'failed'} the last time crew ran it`);

  heading('Members');
  const spendByMember = new Map(store.spendByMember(run.id).map((row) => [row.member, row]));
  for (const member of store.listMembers(run.id)) {
    const unread = store.unreadFor(run.id, member.name).length;
    const used = spendByMember.get(member.name);
    const money = used ? ` · ${used.costUsd === null ? `${used.input + used.cacheRead + used.cacheWrite + used.output} tokens` : `$${used.costUsd.toFixed(2)}`}` : '';
    line(`  ${member.name.padEnd(10)} ${member.provider.padEnd(10)} turns: ${String(member.turns).padEnd(3)} unread: ${unread}${money}`);
  }
  const spend = store.spend(run.id);
  if (spend.calls) {
    line(
      dim(
        `  total: ${describeUsage({ input: spend.input, output: spend.output, cacheRead: spend.cacheRead, cacheWrite: spend.cacheWrite, costUsd: spend.costUsd })} over ${spend.calls} call(s)`,
      ),
    );
  }

  heading('Board');
  const tasks = store.listTasks(run.id);
  if (!tasks.length) line(dim('  (empty)'));
  for (const task of tasks) {
    const mark = task.status !== 'done' ? dim('·') : isDropped(task) ? dim('-') : green('✓');
    const who = task.assignee ?? 'unclaimed';
    const blocker = blockerOf(task, tasks);
    const waits = blocker ? dim(` (waits for #${blocker})`) : '';
    line(`  ${mark} #${task.id} ${who.padEnd(10)} ${task.title}${waits}${task.result ? dim(` — ${task.result}`) : ''}`);
  }

  const questions = store.questionsForHuman(run.id);
  if (questions.length) {
    heading('Needs you');
    for (const question of questions) {
      line(`  ${cyan(question.from_name)}${question.task_id ? dim(` #${question.task_id}`) : ''}: ${question.body.replace(/\n/g, ' ')}`);
    }
  }

  heading('Mailbox');
  const messages = store.messages(run.id);
  if (!messages.length) line(dim('  (empty)'));
  for (const message of messages.slice(-10)) {
    const about = message.task_id ? dim(` #${message.task_id}`) : '';
    line(`  ${cyan(message.from_name)} → ${message.to_name}${about}: ${message.body.replace(/\n/g, ' ').slice(0, 160)}`);
  }
  store.close();
}

function cmdReport(id?: string) {
  const store = openStore();
  if (!store) process.exit(1);
  const run = resolveRun(store, id);
  if (!run) process.exit(1);
  const path = join(repo, '.crew', 'runs', run.id, 'report.md');
  if (!existsSync(path)) {
    fail(`no report for run ${run.id}`);
    process.exit(1);
  }
  line(readFileSync(path, 'utf8'));
  store.close();
}

function cmdLog(id: string, member?: string) {
  if (!id) {
    fail('usage: crew log <run-id> [member]');
    process.exit(1);
  }
  const dir = join(repo, '.crew', 'runs', id, 'turns');
  if (!existsSync(dir)) {
    fail(`no turns for run ${id}`);
    process.exit(1);
  }
  const files = readdirSync(dir)
    // A member's turns include its answers to a teammate and what it did after asking.
    .filter((f) => !member || (f.startsWith(`${member}-`) && /^\d+(-answer-[a-z0-9_-]+|-after)?\.md$/.test(f.slice(member.length + 1))))
    .sort();
  if (!files.length) {
    fail('nothing stored for that filter');
    process.exit(1);
  }
  for (const file of files) {
    heading(`— ${file}`);
    line(readFileSync(join(dir, file), 'utf8'));
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { rest: positional, flags } = args(rest);

  switch (command) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      line(HELP);
      return;
    case '--version':
    case '-v':
      line(VERSION);
      return;
    case 'init':
      await cmdInit(flags.force === true);
      return;
    case 'doctor':
      await cmdDoctor();
      return;
    case 'up':
    case 'run':
      await cmdUp(positional.join(' '), flags);
      return;
    case 'login':
      await cmdLogin(positional[0]);
      return;
    case 'logout':
      await cmdLogout(positional[0]);
      return;
    case 'status':
      cmdStatus(positional[0]);
      return;
    case 'report':
      cmdReport(positional[0]);
      return;
    case 'log':
      cmdLog(positional[0], positional[1]);
      return;
    case 'ui':
    case 'desktop':
      await cmdDesktop(positional[0]);
      return;
    case 'land':
      cmdLand(positional[0], flags);
      return;
    case 'continue':
      await cmdContinue(positional.join(' '), flags);
      return;
    case 'say':
      cmdSay(positional[0], positional.slice(1).join(' '), flags.run ? String(flags.run) : undefined);
      return;
    case 'mode':
      cmdMode(positional[0], positional[1] ?? (flags.run ? String(flags.run) : undefined));
      return;
    case 'mcp':
      serveMcp(repo);
      return;
    case 'serve':
      // Internal: the native window spawns this and reads the JSON line it prints.
      await startUi({ repo, port: number(flags.port) ?? 0 });
      return;
    default:
      fail(`unknown command "${command}"`);
      line(HELP);
      process.exit(1);
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
