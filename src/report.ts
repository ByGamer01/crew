import { execFileSync } from 'node:child_process';
import type { MemberConfig } from './config.ts';
import { isDropped, type Flow, type Store, type UsageTotals } from './db.ts';
import { describeUsage } from './providers.ts';

/**
 * The report is written by the program, not by a member, so nobody grades
 * their own work. It reads the board and the mail at the end of a run and
 * adds the repository diff as evidence.
 */

function gitStat(repo: string) {
  try {
    const opts = { cwd: repo, encoding: 'utf8' as const, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] as const };
    // trimEnd: the first column of `status --short` and the indent of `diff --stat` are data.
    const status = execFileSync('git', ['status', '--short'], opts).trimEnd();
    const stat = execFileSync('git', ['diff', '--stat'], opts).trimEnd();
    return [status && `Untracked or modified:\n${status}`, stat && `Diff:\n${stat}`].filter(Boolean).join('\n\n');
  } catch {
    return '';
  }
}

export function buildReport(args: {
  goal: string;
  tasks: ReturnType<Store['listTasks']>;
  messages: ReturnType<Store['messages']>;
  questions: ReturnType<Store['questionsForHuman']>;
  members: MemberConfig[];
  rounds: number;
  repo: string;
  branchDiffs?: Array<{ member: string; branch: string; stat: string }>;
  spend?: UsageTotals;
  budgetUsd?: number | null;
  flow?: Flow;
  lead?: string | null;
  /** How the project's check ended the last time crew ran it. */
  check?: { command: string; passed: boolean; after: string } | null;
  /** True when the human stopped the run mid-flight. */
  stopped?: boolean;
}) {
  const { goal, tasks, messages, questions, members, rounds, repo, branchDiffs = [], spend, budgetUsd = null, flow = 'peers', lead, check = null, stopped = false } = args;
  const lastFailure = messages.filter((m) => m.from_name === 'check' && m.body.includes('\n')).at(-1)?.body.split('\n').slice(1).join('\n');
  const done = tasks.filter((t) => t.status === 'done');
  const open = tasks.filter((t) => t.status !== 'done');
  const stat = gitStat(repo);

  const taskLine = (t: (typeof tasks)[number]) => {
    const who = t.assignee ?? 'nobody';
    // A dropped duplicate is closed, but it is not work done.
    const mark = t.status !== 'done' ? '[ ]' : isDropped(t) ? '[-]' : '[x]';
    return `- ${mark} #${t.id} ${who}: ${t.title}${t.result ? `\n      → ${t.result.replace(/\n/g, ' ')}` : ''}`;
  };

  return [
    `# ${goal}`,
    '',
    `Run \`${new Date().toISOString().slice(0, 16).replace('T', ' ')}\` · ${flow === 'lead' ? `${members.length} members, lead: ${lead}` : flow === 'relay' ? `relay ${members.map((m) => m.name).join(' → ')}` : `${members.length} peers`} · ${rounds} round(s) · ${done.length}/${tasks.length} tasks closed`,
    ...(stopped ? ['Stopped on request: the calls in flight were killed and no new round was started.', ''] : []),
    ...(spend && spend.calls
      ? [
          `Cost \`${describeUsage({ input: spend.input, output: spend.output, cacheRead: spend.cacheRead, cacheWrite: spend.cacheWrite, costUsd: spend.costUsd })}\` over ${spend.calls} call(s)${budgetUsd !== null ? ` · budget $${budgetUsd.toFixed(2)} a pass` : ''}.`,
        ]
      : []),
    ...(check ? [`Check \`${check.command}\` ${check.passed ? 'passed' : 'FAILED'} after ${check.after}.`] : []),
    // The conversation shows one line per check note, so a failure that stands gets its output once here.
    ...(check && !check.passed && lastFailure ? ['', '~~~', lastFailure, '~~~'] : []),
    '',
    '## Board',
    '',
    ...(tasks.length ? tasks.map(taskLine) : ['(empty)']),
    '',
    open.length ? `Open: ${open.length} task(s). Run \`crew up\` again on the same goal, or finish them by hand.` : 'Everything on the board is closed.',
    '',
    ...(questions.length
      ? ['## Needs you', '', ...questions.map((q) => `- **${q.from_name}**${q.task_id ? ` on #${q.task_id}` : ''}: ${q.body.replace(/\n/g, ' ')}`), '']
      : []),
    '## Conversation',
    '',
    ...(messages.length
      ? messages.map((m) => {
          // A failed check repeats its output for every reopened task; the mailbox keeps it whole.
          const body = m.from_name === 'check' ? m.body.split('\n')[0] : m.body;
          return `- ${m.task_id ? `[task #${m.task_id}] ` : ''}**${m.from_name} → ${m.to_name}**: ${body.replace(/\n/g, ' ')}`;
        })
      : ['(nobody wrote to anybody)']),
    '',
    ...(branchDiffs.length
      ? [
          '## Branches',
          '',
          ...branchDiffs.map((d) => `- **${d.member}** \`${d.branch}\`\n\n~~~\n${d.stat || '(no changes)'}\n~~~`),
          '',
          'Land them with `crew land`.',
          '',
        ]
      : []),
    stat ? `## Repository\n\n~~~\n${stat}\n~~~\n` : '',
    'Turns and full replies live in the run folder: `crew log` prints them.',
    '',
  ].join('\n');
}
