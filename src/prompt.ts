import { Store, taskLabel, type MessageRow, type RunMode } from './db.ts';
import { resolveFlow, type Config, type MemberConfig, type RunOptions } from './config.ts';

/**
 * What each member sees every round: the goal, the team, the board, its own
 * tasks and its inbox — plus the rules of the protocol block it must answer
 * with. Everyone gets the same shape; the flow only changes who plans, who is
 * handed work and who hands over to whom.
 */

/** The run's flow as one member sees it. */
export type FlowView =
  | { kind: 'peers' }
  | { kind: 'lead'; lead: string }
  /** `stage` is set while the relay is passing through; afterwards it is undefined. */
  | { kind: 'relay'; order: string[]; stage?: number };

const F = '```';
const block = (lines: string[]) => [F + 'crew', ...lines, F].join('\n');

const PROTOCOL_RULES = [
  'Protocol rules:',
  '- End your reply with exactly one ' + F + 'crew block and nothing after it.',
  '- Inside the block use only these line forms:',
  '  task add: <a task you are taking; it becomes yours>',
  '  task add unowned: <work for whoever wants it>',
  '  task add for <member>: <a task you hand to that teammate>',
  '  task add after #<id>: <work that can only start once that task is closed> (also with for <member> or unowned)',
  '  task claim <id> (also with for <member>, to hand them a task nobody owns)',
  '  task done <id>: <what you changed>',
  '  task done: <what you changed> (closes the task you added just above, in this block)',
  '  task drop <id>: <why> (a duplicate or obsolete task you wrote, own, or nobody owns)',
  '  msg <member>: <message>',
  '  msg <member> #<id>: <message about that task>',
  '  msg human: <question for the person running the crew>',
  '  ask <member>: <a question you need answered now: they answer this round and you go on with the answer>',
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
  // Agents add a task and close it in the same block; without this they guess #1.
  const next = `(a task added now gets #${store.nextTaskId(runId)}, or a later one if a teammate adds first: close a task you add in this block with \`task done:\`, no id)`;
  if (!tasks.length) return `(nothing on the board yet)\n${next}`;
  const done = tasks.filter((t) => t.status === 'done');
  const hidden = Math.max(0, done.length - doneLimit);
  const shown = tasks.filter((t) => t.status !== 'done' || done.indexOf(t) >= hidden);
  const line = (t: (typeof tasks)[number]) => {
    const who = taskLabel(t, tasks);
    return `- #${t.id} [${who}] ${t.title}${t.result ? ` — ${t.result}` : ''}`;
  };
  return [
    ...(hidden ? [`(${hidden} older closed task(s) folded away: ids ${done.slice(0, hidden).map((t) => `#${t.id}`).join(' ')})`] : []),
    ...shown.map(line),
    next,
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
    // Who may run commands decides who can be handed "run the tests".
    .map((m) => `${m.name} (${m.provider}${m.role ? `, ${m.role}` : ''}, ${m.permission === 'full' ? 'edits files and runs commands' : 'edits files, cannot run commands'})${m.name === self ? ' — you' : ''}`)
    .join(', ');
}

/** What a member hears when the human switches the mode in the middle of its conversation. */
export const modeSwitched: Record<RunMode, string> = {
  plan: 'The human switched this run to PLANNING mode: stop executing. Analyse, propose and critique — nobody edits files while planning.',
  work: 'The human switched this run to WORK mode: the planning phase is over. The board is now the plan: claim the work you understand best and execute it. Proposals you disagreed with can still be challenged in a message.',
};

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
  flow?: FlowView;
  /** The check's failure output from before anyone started; shown in the first round. */
  checkBefore?: string | null;
}) {
  const { config, goal, member, board, inbox, mine, round, maxTurns } = args;
  const mode = args.mode ?? 'work';
  const kickoff = round === 0;
  const planning = mode === 'plan';
  const flow = args.flow ?? { kind: 'peers' };
  const speciality = member.role ? ` Your speciality: ${member.role}.` : '';
  const leading = flow.kind === 'lead' && flow.lead === member.name;
  const stage = flow.kind === 'relay' ? flow.stage : undefined;
  const before = flow.kind === 'relay' && stage !== undefined ? flow.order[stage - 1] : undefined;
  const after = flow.kind === 'relay' && stage !== undefined ? flow.order[stage + 1] : undefined;
  const n = config.members.length;
  // Working peers open with one member splitting the goal; the rest start from its board.
  const opener = flow.kind === 'peers' && !planning && kickoff && n > 1 ? config.members[0].name : null;
  const opening = opener === member.name;
  // Peers start together blind to each other's board entries; without a split they all write down the same work.
  const roster = config.members
    .filter((m) => m.name !== member.name)
    .map((m) => (m.role ? `${m.name} (${m.role})` : m.name))
    .join(', ');
  const intro =
    flow.kind === 'lead'
      ? leading
        ? `You are ${member.name}, the lead of a crew of ${n} working in this repository. You do not have to do the work yourself: you split the goal, hand each part to the teammate best suited for it, and review what comes back.${speciality}`
        : `You are ${member.name}, one of ${n} developers working in this repository. ${flow.lead} leads this run: it hands out the work and reviews it.${speciality}`
      : flow.kind === 'relay'
        ? `You are ${member.name}, one of ${n} developers working in this repository as a relay: ${flow.order.join(' → ')}. Each one does its part and hands over to the next.${speciality}`
        : `You are ${member.name}, one of ${n} developers working in this repository as equals. There is no leader and nobody assigns you work: the team coordinates on a shared board and by messaging each other.${speciality}`;
  const where =
    stage !== undefined
      ? `You are stage ${stage + 1} of ${n}. ${before ? `${before} worked before you; what they handed over is in your inbox and on the board.` : 'You go first: the board is empty.'} ${after ? `${after} works after you.` : 'You are the last stage.'}`
      : kickoff
        ? planning
          ? 'This is the first round of the PLANNING phase: the board is empty and nobody has proposed anything yet.'
          : opener && !opening
            ? `This is the first round: ${opener} went first and wrote the split of the goal on the board.`
            : 'This is the first round: the board is still empty.'
        : `Round ${round} of at most ${maxTurns}.`;
  // Without it an agent that may not run commands burns a turn trying to run the tests.
  const check = config.check
    ? `- crew runs \`${config.check}\` after every round in which tasks were closed; a failure reopens the task for whoever closed it, with the output.${member.permission === 'full' ? '' : ' You cannot run commands: do not try, crew runs it for you.'}`
    : '';
  // Otherwise the team reads failures that were there before as its own, and crew reopens tasks for them.
  const failingBefore =
    check && args.checkBefore
      ? `- Before anyone started, \`${config.check}\` already fails. These failures are not caused by this run; fix them only if the goal asks for it:\n~~~text\n${args.checkBefore.split('\n').slice(-15).join('\n')}\n~~~`
      : '';
  const shared = [
    ...(check ? [check] : []),
    ...(failingBefore ? [failingBefore] : []),
    "- If a decision is the human's (scope, taste, a destructive action), ask with `msg human: <question>` and keep working on something else meanwhile.",
    '- You are allowed to disagree. If a task is wrong or duplicated, say so in a message and explain why.',
    "- If you cannot go on without a teammate's answer, `ask <member>: <question>`: they answer this round and you continue with it. Do not decide what depends on the answer in the same block: ask, end with `done:`, and act once you have it. A plain `msg` is read on their next turn.",
    '- Stay inside the files your tasks involve: the others are editing other files at the same time. Do not run git commands that rewrite history and do not push.',
  ];
  const steps: string[] =
    planning || flow.kind === 'peers'
      ? []
      : leading
        ? [
            kickoff
              ? '- Read the repository enough to know what this goal needs. Then hand the work out: one `task add for <member>: <task>` per piece, to whoever suits it best. Keep a piece yourself with `task add:` only when that is quicker than explaining it.'
              : '- Each `closed #<id>` in your inbox is a teammate\'s result. Check it in the repository. If it is not right, hand a follow-up with `task add for <member>: <what to fix>`; if it is right, move on.',
            '- Work left unclaimed on the board is yours to hand out (`task claim <id> for <member>`) or to take (`task claim <id>`). Answer whoever asked you something.',
            '- When the goal is met, end with `done:` and no new tasks: the run stops when the board is clear.',
            ...shared,
          ]
        : flow.kind === 'lead'
          ? [
              `- Do the tasks you were given in the repository and close each with \`task done <id>: <result>\`: the result goes back to ${flow.lead}.`,
              `- If a task is unclear or wrong, message ${flow.lead} with its id. Work nobody gave you goes to ${flow.lead} as a message, not on the board.`,
              ...shared,
            ]
          : stage !== undefined
            ? [
                '- Do your part of the goal now, in the repository, in this one turn. Close tasks given to you with `task done <id>: <result>`.',
                '- Work you leave for a later stage goes to them with `task add for <member>: <task>`.',
                after
                  ? `- End by handing over: \`msg ${after}: <what you did and what they should do next>\`.`
                  : '- Review what the stages before you did. If something is wrong, give it back with `task add for <member>: <what to fix>`.',
                ...shared,
              ]
            : [
                '- The relay has passed: finish the tasks you were given and close each with `task done <id>: <result>`. Answer whoever wrote to you.',
                ...shared,
              ];
  return [
    intro,
    `Goal the team shares: ${goal}`,
    // Otherwise a greeting becomes a project: the agents invent work and ask the human what to build.
    'This is what the human wrote, as written. If it asks for no work (a greeting, a question, a remark), just answer it in a line or two, add no tasks and end your block with `done:` alone. Do not ask what to build.',
    `Team: ${renderTeam(config, member.name)}.`,
    ...(args.worktree
      ? [
          `You are working in your own copy of the repository at ${args.worktree.path}, on branch ${args.worktree.branch}. Other peers have their own copies: your edits are not visible to them until the human lands the branches. Do not merge, rebase or push; just work and close tasks.`,
        ]
      : []),
    where,
    ...(args.modeChanged ? [modeSwitched[mode]] : []),
    `Shared board:\n${board}`,
    ...(planning
      ? []
      : [
          `Your open tasks:\n${
            mine ||
            (flow.kind === 'lead' && !leading ? `(nothing given to you yet — ${flow.lead} hands out the work)` : '(nothing claimed by you — take something unclaimed or add what is missing)')
          }`,
        ]),
    `Inbox (messages since your last turn):\n${inbox}`,
    ...(args.others && args.others.length
      ? [
          'What the others did on their last turn (they work in the same repository):',
          ...args.others.map((other) => `- ${other.name}: ${other.text}`),
        ]
      : []),
    steps.length
      ? ['What to do this round:', ...steps, '- Keep it short: a couple of lines and the block. Every word you write is paid for by whoever runs the crew. Code, commands and paths stay exact.'].join('\n')
      : [
      'What to do this round:',
      planning
        ? kickoff
          ? '- Read the repository enough to understand what the goal needs. Propose the work as `task add unowned:` lines — proposals only: in planning nobody owns or executes anything.'
          : '- React to the proposals on the board and in your inbox: agree, disagree, refine. Add work nobody wrote down with `task add unowned:`.'
        : kickoff
          ? opening
            ? `- Read the repository enough to know what this goal needs. You go first: split it on the board. Write the part YOU take with \`task add:\` (one per file you will touch), and hand each other part to whoever suits it with \`task add for <member>:\`: ${roster}. They start right after you, from this board.`
            : opener
              ? `- Read the board first: ${opener} split the goal there. Do what it handed you (\`task claim <id>\`, then the work), take unclaimed parts that fit you, and add only work nobody wrote down.`
              : '- Read the repository enough to know what this goal needs. Then write the parts YOU are taking with `task add:` (one per file you will touch; what you add is yours). If you spot work that belongs to someone else, write it as `task add unowned:` so they can take it.'
          : '- Take unclaimed work from the board with `task claim <id>`, do your own tasks in the repository, and close each one with `task done <id>: <result>`. Only the owner closes a task.',
      planning
        ? '- Give your point of view in your reply: the approach you would take, what is risky, what you think the others are getting wrong. Be concrete; disagreement is the point of planning.'
        : '- If you find something nobody wrote down (a test, a doc line, a broken edge case), add it.',
      planning
        ? '- Do NOT claim tasks, close tasks or edit files in planning mode: this phase is analysis and debate only.'
        : "- Answer whoever wrote to you. If you need a decision or a hand, message the person who owns that part, quoting the task id; if you cannot go on without the answer, `ask <member>: <question>` and they answer this round; act on what depends on it only once you have it.",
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
      // Mail alone does not keep a peer run alive (run.ts), so a promised review would never happen.
      planning
        ? ''
        : '- The run ends once every task on the board is closed. To check a teammate\'s work, write it down (`task add after #<id>: review <what>`) instead of promising to look later.',
      ...(member.permission === 'full' && !planning
        ? [
            '- When a command prints a wall of output, keep the script that prints only the lines that matter in `.crew/blocks/` and run it again next round instead of re-reading everything.',
          ]
        : []),
      planning ? '' : check,
      planning ? '' : failingBefore,
      '- Keep it short: a couple of lines and the block. Every word you write is paid for by whoever runs the crew. Code, commands and paths stay exact.',
    ]
      .filter((line) => line !== '')
      .join('\n'),
    'Reply with a short account of your round for the humans reading later, then exactly one protocol block:',
    block([
      'task add: <only if you are taking work nobody wrote down>',
      ...(flow.kind === 'peers' ? ['task add unowned: <work that belongs to someone else>'] : ['task add for <member>: <work you hand to that teammate>']),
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
  const { flow, lead } = resolveFlow(config, options.flow, options.lead);
  // The member whose prompt shows the flow best: the lead, or the relay's first stage.
  const member = config.members.find((m) => m.name === lead) ?? config.members[0];
  const view: FlowView =
    flow === 'lead' ? { kind: 'lead', lead: lead as string } : flow === 'relay' ? { kind: 'relay', order: config.members.map((m) => m.name) } : { kind: 'peers' };
  const mode = options.mode ?? 'work';
  const maxTurns = options.maxTurns ?? config.limits?.maxTurns ?? 4;
  return {
    kickoff: peerPrompt({
      config,
      goal: options.goal,
      member,
      board: '(nothing on the board yet)',
      inbox: '(no new messages)',
      mine: '',
      round: 0,
      maxTurns,
      mode,
      flow: view.kind === 'relay' ? { ...view, stage: 0 } : view,
    }),
    round: peerPrompt({
      config,
      goal: options.goal,
      member,
      board: '- #1 [unclaimed] fix the failing test in calc.js',
      inbox: '[task #1] bruno: the helper lives in lib/math.js',
      mine: '',
      round: 1,
      maxTurns,
      mode,
      flow: view,
    }),
  };
}
