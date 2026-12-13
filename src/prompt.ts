import { Store, type MessageRow, type RunMode } from './db.ts';
import type { Config, MemberConfig, RunOptions } from './config.ts';

/**
 * What each peer sees every round: the goal, the team, the board, its own
 * tasks and its inbox — plus the rules of the protocol block it must answer
 * with. Everyone gets the same shape; nobody gets a special role.
 */

const F = '```';
const block = (lines: string[]) => [F + 'crew', ...lines, F].join('\n');

const PROTOCOL_RULES = [
  'Protocol rules:',
  '- End your reply with exactly one ' + F + 'crew block and nothing after it.',
  '- Inside the block use only these line forms:',
  '  task add: <a task you are taking; it becomes yours>',
  '  task add unowned: <work for whoever wants it>',
  '  task claim <id>',
  '  task done <id>: <what you changed>',
  '  msg <member>: <message>',
  '  msg <member> #<id>: <message about that task>',
  '  msg human: <question for the person running the crew>',
  '  done: <one line summary of your round>',
  '- Never invent ids: use the ids on the board.',
].join('\n');

/**
 * The board goes into every prompt, so it must not grow forever: open work is
 * always shown, closed work is folded to the last few lines. A peer that needs
 * an old result can ask for it; nobody should pay to re-read a finished week.
 */
export function renderBoard(store: Store, runId: string, doneLimit = 8) {
  const tasks = store.listTasks(runId);
  if (!tasks.length) return '(nothing on the board yet)';
  const done = tasks.filter((t) => t.status === 'done');
  const hidden = Math.max(0, done.length - doneLimit);
  const shown = tasks.filter((t) => t.status !== 'done' || done.indexOf(t) >= hidden);
  const line = (t: (typeof tasks)[number]) => {
    const who = t.status === 'done' ? 'done' : t.assignee ? `claimed by ${t.assignee}` : 'unclaimed';
    return `- #${t.id} [${who}] ${t.title}${t.result ? ` — ${t.result}` : ''}`;
  };
  return [
    ...(hidden ? [`(${hidden} older closed task(s) folded away: ids ${done.slice(0, hidden).map((t) => `#${t.id}`).join(' ')})`] : []),
    ...shown.map(line),
  ].join('\n');
}

export function renderInbox(messages: MessageRow[]) {
  if (!messages.length) return '(no new messages)';
  return messages
    .map((m) => `${m.task_id ? `[task #${m.task_id}] ` : ''}${m.from_name}: ${m.body}`)
    .join('\n');
}

export function renderTeam(config: Config, self: string) {
  return config.members
    .map((m) => `${m.name} (${m.provider}${m.role ? `, ${m.role}` : ''})${m.name === self ? ' — you' : ''}`)
    .join(', ');
}

export function peerPrompt(args: {
  config: Config;
  goal: string;
  member: MemberConfig;
  board: string;
  inbox: string;
  mine: string;
  round: number;
  maxTurns: number;
  worktree?: { branch: string; path: string };
  /** What each peer said it did on its last turn, so everyone sees the work. */
  others?: Array<{ name: string; text: string }>;
  /**
   * Repeat the protocol rules. A resumed session already has them, and they
   * are the same lines every round: sending them again is paid input.
   */
  rules?: boolean;
  /** `plan`: propose and debate, nobody edits. `work`: claim and execute. */
  mode?: RunMode;
  /** The human switched the mode since this peer's last turn. */
  modeChanged?: boolean;
}) {
  const { config, goal, member, board, inbox, mine, round, maxTurns } = args;
  const mode = args.mode ?? 'work';
  const kickoff = round === 0;
  const planning = mode === 'plan';
  return [
    `You are ${member.name}, one of ${config.members.length} developers working in this repository as equals. There is no leader and nobody assigns you work: the team coordinates on a shared board and by messaging each other.${member.role ? ` Your speciality: ${member.role}.` : ''}`,
    `Goal the team shares: ${goal}`,
    `Team: ${renderTeam(config, member.name)}.`,
    ...(args.worktree
      ? [
          `You are working in your own copy of the repository at ${args.worktree.path}, on branch ${args.worktree.branch}. Other peers have their own copies: your edits are not visible to them until the human lands the branches. Do not merge, rebase or push; just work and close tasks.`,
        ]
      : []),
    kickoff
      ? planning
        ? 'This is the first round of the PLANNING phase: the board is empty and nobody has proposed anything yet.'
        : 'This is the first round: the board is still empty.'
      : `Round ${round} of at most ${maxTurns}.`,
    ...(args.modeChanged
      ? [
          planning
            ? 'The human switched this run to PLANNING mode: stop executing. Analyse, propose and critique — nobody edits files while planning.'
            : 'The human switched this run to WORK mode: the planning phase is over. The board is now the plan: claim the work you understand best and execute it. Proposals you disagreed with can still be challenged in a message.',
        ]
      : []),
    `Shared board:\n${board}`,
    ...(planning
      ? []
      : [`Your open tasks:\n${mine || '(nothing claimed by you — take something unclaimed or add what is missing)'}`]),
    `Inbox (messages since your last turn):\n${inbox}`,
    ...(args.others && args.others.length
      ? [
          'What the others did on their last turn (they work in the same repository):',
          ...args.others.map((other) => `- ${other.name}: ${other.text}`),
        ]
      : []),
    [
      'What to do this round:',
      planning
        ? kickoff
          ? '- Read the repository enough to understand what the goal needs. Propose the work as `task add unowned:` lines — proposals only: in planning nobody owns or executes anything.'
          : '- React to the proposals on the board and in your inbox: agree, disagree, refine. Add work nobody wrote down with `task add unowned:`.'
        : kickoff
          ? '- Read the repository enough to know what this goal needs. Then write the parts YOU are taking with `task add:` (one per file you will touch; what you add is yours). If you spot work that belongs to someone else, write it as `task add unowned:` so they can take it.'
          : '- Take unclaimed work from the board with `task claim <id>`, do your own tasks in the repository, and close each one with `task done <id>: <result>`. Only the owner closes a task.',
      planning
        ? '- Give your point of view in your reply: the approach you would take, what is risky, what you think the others are getting wrong. Be concrete; disagreement is the point of planning.'
        : '- If you find something nobody wrote down (a test, a doc line, a broken edge case), add it.',
      planning
        ? '- Do NOT claim tasks, close tasks or edit files in planning mode: this phase is analysis and debate only.'
        : '- Answer whoever wrote to you. If you need a decision or a hand, message the person who owns that part, quoting the task id.',
      planning
        ? "- If a decision is the human's (scope, taste, budget), ask with `msg human: <question>`."
        : '- Stay inside the files your tasks involve: the others are editing other files at the same time. Do not run git commands that rewrite history and do not push.',
      '- You are allowed to disagree. If a task on the board is wrong or duplicated, say so in a message and explain why.',
      planning
        ? '- Keep proposing and challenging until the board looks like a plan you would defend.'
        : "- If a decision is the human's (scope, taste, a destructive action), ask with `msg human: <question>` and keep working on something else meanwhile.",
      planning
        ? ''
        : '- Do not wait for permission: if the work is clear and small, do it this round.',
      ...(member.permission === 'full'
        ? [
            '- When a command prints a wall of output, keep the script that prints only the lines that matter in `.crew/blocks/` and run it again next round instead of re-reading everything.',
          ]
        : []),
      '- Keep it short: a couple of lines and the block. Every word you write is paid for by whoever runs the crew. Code, commands and paths stay exact.',
    ]
      .filter((line) => line !== '')
      .join('\n'),
    'Reply with a short account of your round for the humans reading later, then exactly one protocol block:',
    block([
      'task add: <only if you are taking work nobody wrote down>',
      'task add unowned: <work that belongs to someone else>',
      'task claim <id>',
      'task done <id>: <what you changed>',
      'msg <member> #<id>: <what they need to know>',
      'done: <one line summary of your round>',
    ]),
    ...(args.rules === false ? [] : [PROTOCOL_RULES]),
  ].join('\n\n');
}

/** The prompts `crew up --dry-run` prints, with a mocked board: nothing is called. */
export function dryRunPrompts(options: RunOptions) {
  const { config } = options;
  const member = config.members[0];
  const mode = options.mode ?? 'work';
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
      mode,
    }),
    round: peerPrompt({
      config,
      goal: options.goal,
      member,
      board: '- #1 [unclaimed] fix the failing test in calc.js',
      inbox: '[task #1] bruno: the helper lives in lib/math.js',
      mine: '',
      round: 1,
      maxTurns: options.maxTurns ?? config.limits?.maxTurns ?? 4,
      mode,
    }),
  };
}
