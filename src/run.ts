import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store, type MessageRow } from './db.ts';
import { parseDirectives, stripProtocol } from './protocol.ts';
import { getProvider, which } from './providers.ts';
import { dim, step, warn } from './ui.ts';

export type MemberConfig = {
  name: string;
  provider: string;
  model?: string;
  role?: string;
  command?: string;
  /** "edits" (default) writes files only; "full" may also run commands. */
  permission?: 'edits' | 'full';
};

export type Config = {
  leader: string;
  members: MemberConfig[];
  limits?: {
    maxTurns?: number;
    timeoutSeconds?: number;
  };
};

export type RunOptions = {
  repo: string;
  goal: string;
  config: Config;
  maxTurns?: number;
  timeoutSeconds?: number;
};

export type RunResult = {
  runId: string;
  dir: string;
  reportPath: string;
  tasks: ReturnType<Store['listTasks']>;
  messages: ReturnType<Store['messages']>;
  failures: Array<{ member: string; error: string }>;
};

const F = '```';
const block = (lines: string[]) => [F + 'buzon', ...lines, F].join('\n');

const PROTOCOL_RULES = [
  'Protocol rules:',
  '- End your reply with exactly one ' + F + 'buzon block and nothing after it.',
  '- Inside the block use only these line forms:',
  '  msg <member>: <message for that member>',
  '  task <id> done: <what you changed>',
  '  done: <one line summary of this turn>',
  '- You may send several msg lines, to the leader or to any teammate.',
  '- Never invent task ids: use the ids from your task list.',
].join('\n');

export function loadConfig(repo: string): Config {
  const path = join(repo, 'buzon.json');
  if (!existsSync(path)) {
    throw new Error(`No buzon.json in ${repo}. Run \`buzon init\` first.`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Config;
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    throw new Error('buzon.json has no members.');
  }
  const leader = raw.leader ?? raw.members[0].name;
  return { ...raw, leader };
}

function uniqueRunId() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function renderBoard(store: Store, runId: string) {
  const tasks = store.listTasks(runId);
  if (!tasks.length) return '(the board is empty)';
  return tasks
    .map((t) => `- #${t.id} [${t.status}] ${t.assignee}: ${t.title}${t.result ? ` — ${t.result}` : ''}`)
    .join('\n');
}

function renderInbox(messages: MessageRow[]) {
  if (!messages.length) return '(no new messages)';
  return messages.map((m) => `from ${m.from_name}: ${m.body}`).join('\n');
}

function renderRoster(config: Config, self: string) {
  return config.members
    .filter((m) => m.name !== self)
    .map((m) => `${m.name} (${m.provider}${m.role ? `, ${m.role}` : ''})`)
    .join(', ');
}

function planPrompt(config: Config, goal: string) {
  const teammates = config.members.filter((m) => m.name !== config.leader);
  return [
    `You are ${config.leader}, the leader of a team of AI coding agents working in this repository.`,
    `Team goal: ${goal}`,
    `Teammates: ${teammates.map((t) => `${t.name} (${t.provider}${t.role ? `, ${t.role}` : ''})`).join(', ')}`,
    'Split the goal into one concrete task per teammate. Each task must be independent, must own different files, and must be small enough for a single work session. Do not do the work yourself.',
    'Reply with a two-line plan in prose, then exactly one protocol block:',
    block([...teammates.map((t) => `plan ${t.name}: <short, concrete task title>`), 'done: <one line summary of the plan>']),
    PROTOCOL_RULES,
  ].join('\n\n');
}

function teammatePrompt(args: {
  config: Config;
  goal: string;
  member: MemberConfig;
  board: string;
  inbox: string;
  openTasks: string;
  round: number;
}) {
  const { config, goal, member, board, inbox, openTasks, round } = args;
  return [
    `You are ${member.name}, a member of a team of AI coding agents working in this repository.${member.role ? ` Your role: ${member.role}.` : ''}`,
    `Team goal: ${goal}`,
    `Team: ${renderRoster(config, member.name)}. The leader is ${config.leader}.`,
    `Round ${round} of this run.`,
    `Your open tasks:\n${openTasks || '(none assigned to you)'}`,
    `Shared board:\n${board}`,
    `Inbox (messages since your last turn):\n${inbox}`,
    'Do the work now, editing files in this repository. Stay inside the files your tasks imply: another agent may be editing other files at the same time. Do not run git commands that rewrite history and do not push.',
    'When you are done with this turn, reply with a short account of what you did, then exactly one protocol block:',
    block([
      `msg ${config.leader}: <what the leader needs to know, if anything>`,
      'task <id> done: <what you changed>',
      'done: <one line summary of your turn>',
    ]),
    PROTOCOL_RULES,
  ].join('\n\n');
}

function leaderFinalPrompt(args: {
  config: Config;
  goal: string;
  board: string;
  messages: string;
  summaries: string;
}) {
  return [
    `You are ${args.config.leader}, the leader of a team of AI coding agents. The team has finished its rounds.`,
    `Team goal: ${args.goal}`,
    `Shared board:\n${args.board}`,
    `What each member reported:\n${args.summaries || '(nothing)'}`,
    `Mailbox:\n${args.messages || '(empty)'}`,
    'Verify the repository state yourself before answering: read the changed files and run the project checks you can run. Then write the final report for the person who asked.',
    'The report must say what changed, what was verified, what is still open, and anything that looked wrong.',
    'Reply with the report in prose, then exactly one protocol block:',
    block(['done: <one line summary of the run>']),
    PROTOCOL_RULES,
  ].join('\n\n');
}

type Call = { text: string; error: string | null; exitCode: number | null };

function invoke(args: {
  repo: string;
  member: MemberConfig;
  prompt: string;
  timeoutSeconds: number;
}): Promise<Call> {
  const provider = getProvider(args.member.provider);
  if (!provider) {
    return Promise.resolve({ text: '', error: `unknown provider "${args.member.provider}"`, exitCode: null });
  }
  if (provider.id !== 'custom' && !which(provider.bin)) {
    return Promise.resolve({ text: '', error: `${provider.bin} is not installed`, exitCode: null });
  }

  const inv = provider.build(args.prompt, {
    model: args.member.model,
    repo: args.repo,
    command: args.member.command,
    permission: args.member.permission ?? 'edits',
  });

  return new Promise((resolve) => {
    const child = spawn(inv.cmd, inv.args, {
      cwd: args.repo,
      shell: inv.shell ?? false,
      env: { ...process.env, BUZON_MEMBER: args.member.name, BUZON_PROVIDER: args.member.provider },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    let settled = false;
    const finish = (result: Call) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000);
      finish({ text: out, error: `timed out after ${args.timeoutSeconds}s`, exitCode: null });
    }, args.timeoutSeconds * 1000);

    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (err += String(d)));
    child.on('error', (e) => finish({ text: out, error: e.message, exitCode: null }));
    child.on('close', (code) =>
      finish({
        text: out,
        error: code === 0 ? null : err.trim().slice(-600) || `exited with code ${code}`,
        exitCode: code,
      }),
    );

    if (inv.stdin) child.stdin.end(inv.stdin);
    else child.stdin.end();
  });
}

export async function runTeam(options: RunOptions): Promise<RunResult> {
  const { repo, goal, config } = options;
  const maxTurns = options.maxTurns ?? config.limits?.maxTurns ?? 3;
  const timeoutSeconds = options.timeoutSeconds ?? config.limits?.timeoutSeconds ?? 900;

  const runId = uniqueRunId();
  const dir = join(repo, '.buzon', 'runs', runId);
  const turnsDir = join(dir, 'turns');
  mkdirSync(turnsDir, { recursive: true });

  const store = new Store(join(repo, '.buzon', 'buzon.db'));
  store.createRun(runId, goal);

  for (const m of config.members) {
    store.addMember(runId, { name: m.name, provider: m.provider, model: m.model ?? null, role: m.role ?? null });
    step(m.name, dim(`${m.provider}${m.role ? ` · ${m.role}` : ''}`));
  }

  const leader = config.members.find((m) => m.name === config.leader) ?? config.members[0];
  const teammates = config.members.filter((m) => m.name !== leader.name);
  const failures: Array<{ member: string; error: string }> = [];
  const summaries: string[] = [];
  const muted = new Set<string>();

  const saveTurn = (member: string, round: number, prompt: string, call: Call) => {
    const body = [
      `# ${member} · round ${round}`,
      '',
      '## prompt',
      '',
      F + 'text',
      prompt,
      F,
      '',
      '## reply',
      '',
      F + 'text',
      call.text || '(empty)',
      F,
      '',
      call.error ? `error: ${call.error}` : '',
    ].join('\n');
    writeFileSync(join(turnsDir, `${member}-${String(round).padStart(2, '0')}.md`), body);
  };

  const takeTurn = async (member: MemberConfig, round: number, prompt: string) => {
    const startedAt = new Date().toISOString();
    step(member.name, dim(`round ${round}…`));
    const call = await invoke({ repo, member, prompt, timeoutSeconds });
    saveTurn(member.name, round, prompt, call);
    store.recordTurn(runId, member.name, round, call.exitCode, call.error, startedAt);
    store.bumpTurns(runId, member.name);
    if (call.error) {
      failures.push({ member: member.name, error: call.error });
      warn(`${member.name}: ${call.error}`);
    }
    return call;
  };

  // 1. The leader turns the goal into tasks on the board.
  step(leader.name, dim('planning…'));
  const planCall = await takeTurn(leader, 0, planPrompt(config, goal));
  const planDirs = parseDirectives(planCall.text);

  for (const d of planDirs) {
    if (d.kind === 'plan') {
      const assignee = config.members.find((m) => m.name === d.assignee);
      if (assignee && assignee.name !== leader.name) store.addTask(runId, d.title, d.assignee);
      else warn(`leader planned a task for unknown member "${d.assignee}"`);
    }
  }
  if (!store.listTasks(runId).length && teammates.length) {
    warn('the leader produced no plan; falling back to one task per teammate');
    for (const t of teammates) store.addTask(runId, goal, t.name);
  }

  // 2. Rounds: everyone with open tasks or unread mail takes a turn in parallel.
  for (let round = 1; round <= maxTurns; round++) {
    const active = teammates.filter((m) => {
      if (muted.has(m.name)) return false;
      const unread = store.unreadFor(runId, m.name);
      const open = store.openTasksFor(runId, m.name);
      return round === 1 || unread.length > 0 || open.length > 0;
    });
    if (!active.length) break;

    await Promise.allSettled(
      active.map(async (member) => {
        const unread = store.unreadFor(runId, member.name);
        const open = store.openTasksFor(runId, member.name);
        const prompt = teammatePrompt({
          config,
          goal,
          member,
          board: renderBoard(store, runId),
          inbox: renderInbox(unread),
          openTasks: open.map((t) => `- #${t.id} ${t.title}`).join('\n'),
          round,
        });
        const call = await takeTurn(member, round, prompt);
        store.markRead(unread.map((m) => m.id));

        const dirs = parseDirectives(call.text);
        if (!dirs.length) {
          muted.add(member.name);
          warn(`${member.name} ignored the protocol; not calling it again`);
          return;
        }
        for (const d of dirs) {
          if (d.kind === 'msg') store.send(runId, member.name, d.to, d.body);
          if (d.kind === 'task-done') store.completeTask(runId, d.id, d.result);
          if (d.kind === 'done') summaries.push(`${member.name}: ${d.summary}`);
        }
      }),
    );
  }

  // 3. The leader closes the run with a report it can verify in the repo.
  const allMessages = store.messages(runId);
  const leaderUnread = store.unreadFor(runId, leader.name);
  const finalCall = await takeTurn(
    leader,
    maxTurns + 1,
    leaderFinalPrompt({
      config,
      goal,
      board: renderBoard(store, runId),
      summaries: summaries.join('\n'),
      messages: allMessages.map((m) => `${m.from_name} → ${m.to_name}: ${m.body}`).join('\n'),
    }),
  );

  store.markRead(leaderUnread.map((m) => m.id));

  const report = stripProtocol(finalCall.text) || '(the leader produced no report)';
  const reportPath = join(dir, 'report.md');
  const tasks = store.listTasks(runId);
  writeFileSync(
    reportPath,
    [
      `# ${goal}`,
      '',
      `Run \`${runId}\` · leader ${leader.name}`,
      '',
      report,
      '',
      '## Board',
      '',
      renderBoard(store, runId),
      '',
      '## Mailbox',
      '',
      allMessages.length
        ? allMessages.map((m) => `- **${m.from_name} → ${m.to_name}**: ${m.body.replace(/\n/g, ' ')}`).join('\n')
        : '(no messages)',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'run.json'),
    JSON.stringify({ runId, goal, members: config.members, tasks, failures, summaries }, null, 2),
  );

  store.finishRun(runId, finalCall.error ? 'failed' : 'done', report);
  const messages = store.messages(runId);
  store.close();

  return { runId, dir, reportPath, tasks, messages, failures };
}

export function dryRunPrompts(options: RunOptions) {
  const config = options.config;
  const leader = config.members.find((m) => m.name === config.leader) ?? config.members[0];
  const teammates = config.members.filter((m) => m.name !== leader.name);
  return {
    plan: planPrompt(config, options.goal),
    teammate: teammatePrompt({
      config,
      goal: options.goal,
      member: teammates[0] ?? leader,
      board: '(the board is empty)',
      inbox: '(no new messages)',
      openTasks: '(none assigned to you)',
      round: 1,
    }),
    final: leaderFinalPrompt({ config, goal: options.goal, board: '', messages: '', summaries: '' }),
  };
}
