import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store, type MessageRow } from './db.ts';
import { parseDirectives } from './protocol.ts';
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
  rounds: number;
};

const F = '```';
const block = (lines: string[]) => [F + 'buzon', ...lines, F].join('\n');

const PROTOCOL_RULES = [
  'Protocol rules:',
  '- End your reply with exactly one ' + F + 'buzon block and nothing after it.',
  '- Inside the block use only these line forms:',
  '  task add: <a task you are taking; it becomes yours>',
      '  task add unowned: <work for whoever wants it>',
  '  task claim <id>',
  '  task done <id>: <what you changed>',
  '  msg <member>: <message>',
  '  msg <member> #<id>: <message about that task>',
  '  done: <one line summary of your round>',
  '- Never invent ids: use the ids on the board.',
].join('\n');

export function loadConfig(repo: string): Config {
  const path = join(repo, 'buzon.json');
  if (!existsSync(path)) {
    throw new Error(`No buzon.json in ${repo}. Run \`buzon init\` first.`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Config & { leader?: string };
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    throw new Error('buzon.json has no members.');
  }
  if (raw.leader) {
    warn('"leader" is ignored: every member is a peer now, delete the field');
  }
  return { members: raw.members, limits: raw.limits };
}

function uniqueRunId() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function renderBoard(store: Store, runId: string) {
  const tasks = store.listTasks(runId);
  if (!tasks.length) return '(nothing on the board yet)';
  return tasks
    .map((t) => {
      const who = t.status === 'done' ? 'done' : t.assignee ? `claimed by ${t.assignee}` : 'unclaimed';
      return `- #${t.id} [${who}] ${t.title}${t.result ? ` — ${t.result}` : ''}`;
    })
    .join('\n');
}

function renderInbox(messages: MessageRow[]) {
  if (!messages.length) return '(no new messages)';
  return messages
    .map((m) => `${m.task_id ? `[task #${m.task_id}] ` : ''}${m.from_name}: ${m.body}`)
    .join('\n');
}

function renderTeam(config: Config, self: string) {
  return config.members
    .map((m) => `${m.name} (${m.provider}${m.role ? `, ${m.role}` : ''})${m.name === self ? ' — you' : ''}`)
    .join(', ');
}

function peerPrompt(args: {
  config: Config;
  goal: string;
  member: MemberConfig;
  board: string;
  inbox: string;
  mine: string;
  round: number;
  maxTurns: number;
}) {
  const { config, goal, member, board, inbox, mine, round, maxTurns } = args;
  const kickoff = round === 0;
  return [
    `You are ${member.name}, one of ${config.members.length} developers working in this repository as equals. There is no leader and nobody assigns you work: the team coordinates on a shared board and by messaging each other.${member.role ? ` Your speciality: ${member.role}.` : ''}`,
    `Goal the team shares: ${goal}`,
    `Team: ${renderTeam(config, member.name)}.`,
    kickoff ? 'This is the first round: the board is still empty.' : `Round ${round} of at most ${maxTurns}.`,
    `Shared board:\n${board}`,
    `Your open tasks:\n${mine || '(nothing claimed by you — take something unclaimed or add what is missing)'}`,
    `Inbox (messages since your last turn):\n${inbox}`,
    [
      'What to do this round:',
      kickoff
        ? '- Read the repository enough to know what this goal needs. Then write the parts YOU are taking with `task add:` (one per file you will touch; what you add is yours). If you spot work that belongs to someone else, write it as `task add unowned:` so they can take it.'
        : '- Take unclaimed work from the board with `task claim <id>`, do your own tasks in the repository, and close each one with `task done <id>: <result>`. Only the owner closes a task.',
      '- If you find something nobody wrote down (a test, a doc line, a broken edge case), add it.',
      '- Answer whoever wrote to you. If you need a decision or a hand, message the person who owns that part, quoting the task id.',
      '- Stay inside the files your tasks involve: the others are editing other files at the same time. Do not run git commands that rewrite history and do not push.',
      '- You are allowed to disagree. If a task on the board is wrong or duplicated, say so in a message and explain why.',
      '- Do not wait for permission: if the work is clear and small, do it this round.',
    ].join('\n'),
    'Reply with a short account of your round for the humans reading later, then exactly one protocol block:',
    block([
      'task add: <only if you are taking work nobody wrote down>',
      'task add unowned: <work that belongs to someone else>',
      'task claim <id>',
      'task done <id>: <what you changed>',
      'msg <member> #<id>: <what they need to know>',
      'done: <one line summary of your round>',
    ]),
    PROTOCOL_RULES,
  ].join('\n\n');
}

type Call = { text: string; error: string | null; exitCode: number | null };

function invoke(args: { repo: string; member: MemberConfig; prompt: string; timeoutSeconds: number }): Promise<Call> {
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
      finish({ text: out, error: code === 0 ? null : err.trim().slice(-600) || `exited with code ${code}`, exitCode: code }),
    );

    if (inv.stdin) child.stdin.end(inv.stdin);
    else child.stdin.end();
  });
}

/**
 * The program is the scrum master: it keeps the board, carries the mail and
 * stops the rounds. It never decides what the work is.
 */
export async function runTeam(options: RunOptions): Promise<RunResult> {
  const { repo, goal, config } = options;
  const maxTurns = options.maxTurns ?? config.limits?.maxTurns ?? 4;
  const timeoutSeconds = options.timeoutSeconds ?? config.limits?.timeoutSeconds ?? 900;

  if (!config.members.length) throw new Error('the team has no members');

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

  const failures: Array<{ member: string; error: string }> = [];
  const muted = new Set<string>();
  let rounds = 0;

  const saveTurn = (member: string, round: number, prompt: string, call: Call) => {
    writeFileSync(
      join(turnsDir, `${member}-${String(round).padStart(2, '0')}.md`),
      [
        `# ${member} · round ${round}`,
        '',
        '## prompt',
        '',
        '~~~text',
        prompt,
        '~~~',
        '',
        '## reply',
        '',
        '~~~text',
        call.text || '(empty)',
        '~~~',
        '',
        call.error ? `error: ${call.error}` : '',
      ].join('\n'),
    );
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

  const apply = (member: MemberConfig, text: string) => {
    const directives = parseDirectives(text);
    if (!directives.length) {
      muted.add(member.name);
      warn(`${member.name} ignored the protocol; not calling it again`);
      return;
    }
    for (const d of directives) {
      switch (d.kind) {
        case 'task-add': {
          const owner = d.unowned ? null : member.name;
          store.addTask(runId, d.title, owner);
          step(member.name, dim(`added task${owner ? '' : ' (unowned)'}: ${d.title}`));
          break;
        }
        case 'task-claim':
          if (store.claimTask(runId, d.id, member.name)) step(member.name, dim(`claimed #${d.id}`));
          else step(member.name, dim(`could not claim #${d.id} (already taken or closed)`));
          break;
        case 'task-done': {
          if (!store.getTask(runId, d.id)) step(member.name, dim(`#${d.id} does not exist`));
          else if (store.completeTask(runId, d.id, d.result, member.name)) step(member.name, dim(`closed #${d.id}`));
          else step(member.name, dim(`#${d.id} was already closed or belongs to someone else`));
          break;
        }
        case 'msg':
          store.send(runId, member.name, d.to, d.body, d.taskId);
          step(member.name, dim(`→ ${d.to}${d.taskId ? ` #${d.taskId}` : ''}`));
          break;
        case 'done':
          break;
      }
    }
  };

  // Round 0: everybody reads the repo and writes the work on the board.
  await Promise.allSettled(
    config.members.map(async (member) => {
      const prompt = peerPrompt({
        config,
        goal,
        member,
        board: renderBoard(store, runId),
        inbox: renderInbox([]),
        mine: '',
        round: 0,
        maxTurns,
      });
      const call = await takeTurn(member, 0, prompt);
      apply(member, call.text);
    }),
  );

  if (!store.listTasks(runId).length) {
    warn('nobody wrote a task on the board; falling back to the goal, unclaimed');
    store.addTask(runId, goal, null);
  }

  // Rounds: peers work in parallel, then read what arrived.
  for (let round = 1; round <= maxTurns; round++) {
    const tasks = store.listTasks(runId).filter((t) => t.status === 'open');
    // Mail alone does not keep a run alive: rounds exist to move the board, and
    // two peers answering each other would otherwise never stop.
    if (!tasks.length) break;

    const active = config.members.filter((m) => {
      if (muted.has(m.name)) return false;
      const unread = store.unreadFor(runId, m.name).length;
      const mine = store.openTasksFor(runId, m.name).length;
      return unread > 0 || mine > 0 || tasks.length > 0;
    });
    if (!active.length) break;
    rounds = round;

    await Promise.allSettled(
      active.map(async (member) => {
        const unread = store.unreadFor(runId, member.name);
        const mine = store.openTasksFor(runId, member.name);
        const prompt = peerPrompt({
          config,
          goal,
          member,
          board: renderBoard(store, runId),
          inbox: renderInbox(unread),
          mine: mine.map((t) => `- #${t.id} ${t.title}`).join('\n'),
          round,
          maxTurns,
        });
        const call = await takeTurn(member, round, prompt);
        store.markRead(unread.map((m) => m.id));
        apply(member, call.text);
      }),
    );
  }

  const tasks = store.listTasks(runId);
  const messages = store.messages(runId);
  const report = buildReport({ goal, tasks, messages, members: config.members, rounds, repo });
  const reportPath = join(dir, 'report.md');
  writeFileSync(reportPath, report);
  writeFileSync(
    join(dir, 'run.json'),
    JSON.stringify({ runId, goal, rounds, members: config.members, tasks, messages, failures }, null, 2),
  );

  store.finishRun(runId, failures.length === config.members.length ? 'failed' : 'done', report);
  store.close();

  return { runId, dir, reportPath, tasks, messages, failures, rounds };
}

function gitStat(repo: string) {
  try {
    const opts = { cwd: repo, encoding: 'utf8' as const, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] as const };
    const status = execFileSync('git', ['status', '--short'], opts).trim();
    const stat = execFileSync('git', ['diff', '--stat'], opts).trim();
    return [status && `Untracked or modified:\n${status}`, stat && `Diff:\n${stat}`].filter(Boolean).join('\n\n');
  } catch {
    return '';
  }
}

/** The report is written by the program, not by a member, so nobody grades their own work. */
function buildReport(args: {
  goal: string;
  tasks: ReturnType<Store['listTasks']>;
  messages: ReturnType<Store['messages']>;
  members: MemberConfig[];
  rounds: number;
  repo: string;
}) {
  const { goal, tasks, messages, members, rounds, repo } = args;
  const done = tasks.filter((t) => t.status === 'done');
  const open = tasks.filter((t) => t.status !== 'done');
  const stat = gitStat(repo);

  const taskLine = (t: (typeof tasks)[number]) => {
    const who = t.assignee ?? 'nobody';
    return `- ${t.status === 'done' ? '[x]' : '[ ]'} #${t.id} ${who}: ${t.title}${t.result ? `\n      → ${t.result.replace(/\n/g, ' ')}` : ''}`;
  };

  return [
    `# ${goal}`,
    '',
    `Run \`${new Date().toISOString().slice(0, 16).replace('T', ' ')}\` · ${members.length} peers · ${rounds} round(s) · ${done.length}/${tasks.length} tasks closed`,
    '',
    '## Board',
    '',
    ...(tasks.length ? tasks.map(taskLine) : ['(empty)']),
    '',
    open.length ? `Open: ${open.length} task(s). Run \`buzon up\` again on the same goal, or finish them by hand.` : 'Everything on the board is closed.',
    '',
    '## Conversation',
    '',
    ...(messages.length
      ? messages.map((m) => `- ${m.task_id ? `[task #${m.task_id}] ` : ''}**${m.from_name} → ${m.to_name}**: ${m.body.replace(/\n/g, ' ')}`)
      : ['(nobody wrote to anybody)']),
    '',
    stat ? `## Repository\n\n~~~\n${stat}\n~~~\n` : '',
    'Turns and full replies live in the run folder: `buzon log` prints them.',
    '',
  ].join('\n');
}

export function dryRunPrompts(options: RunOptions) {
  const { config } = options;
  const member = config.members[0];
  return {
    kickoff: peerPrompt({
      config,
      goal: options.goal,
      member,
      board: '(nothing on the board yet)',
      inbox: '(no new messages)',
      mine: '',
      round: 0,
      maxTurns: options.maxTurns ?? config.limits?.maxTurns ?? 4,
    }),
    round: peerPrompt({
      config,
      goal: options.goal,
      member,
      board: '- #1 [unclaimed] fix the failing test in calc.js',
      inbox: '[task #1] otro: the helper lives in lib/math.js',
      mine: '',
      round: 1,
      maxTurns: options.maxTurns ?? config.limits?.maxTurns ?? 4,
    }),
  };
}
