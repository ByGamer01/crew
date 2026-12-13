import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from './db.ts';
import { parseDirectives } from './protocol.ts';
import type { MemberConfig, RunOptions } from './config.ts';
import { peerPrompt, renderBoard, renderInbox } from './prompt.ts';
import { invoke, type Call } from './invoke.ts';
import { buildReport } from './report.ts';
import {
  commitWorktrees,
  createWorktrees,
  diffBranch,
  ensureCrewIgnored,
  headCommit,
  isGitRepo,
  type MemberWorktree,
} from './worktrees.ts';
import { dim, step, warn } from './ui.ts';

export type RunResult = {
  runId: string;
  dir: string;
  reportPath: string;
  tasks: ReturnType<Store['listTasks']>;
  messages: ReturnType<Store['messages']>;
  failures: Array<{ member: string; error: string }>;
  rounds: number;
  worktrees: MemberWorktree[];
};

function uniqueRunId() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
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
  const dir = join(repo, '.crew', 'runs', runId);
  const turnsDir = join(dir, 'turns');
  mkdirSync(turnsDir, { recursive: true });

  const store = new Store(join(repo, '.crew', 'crew.db'));
  store.createRun(runId, goal);

  for (const m of config.members) {
    store.addMember(runId, { name: m.name, provider: m.provider, model: m.model ?? null, role: m.role ?? null });
    step(m.name, dim(`${m.provider}${m.role ? ` · ${m.role}` : ''}`));
  }

  const useWorktrees = options.worktrees ?? config.worktrees ?? false;
  let worktrees: MemberWorktree[] = [];
  if (useWorktrees) {
    if (!isGitRepo(repo)) throw new Error('worktrees need a git repository with at least one commit');
    ensureCrewIgnored(repo);
    const base = headCommit(repo);
    worktrees = createWorktrees(repo, runId, config.members.map((m) => m.name), base);
    for (const worktree of worktrees) store.addWorktree(runId, worktree);
    step('worktrees', dim(`${worktrees.length} branches from ${base.slice(0, 7)}`));
  }
  const cwdFor = (member: MemberConfig) => worktrees.find((w) => w.member === member.name)?.path ?? repo;
  const treeFor = (member: MemberConfig) => worktrees.find((w) => w.member === member.name);

  const failures: Array<{ member: string; error: string }> = [];
  const muted = new Set<string>();
  let rounds = 0;

  const recap = () => {
    const last = store.lastSummaries(runId);
    return config.members
      .filter((m) => last.has(m.name))
      .map((m) => ({ name: m.name, text: last.get(m.name) as string }));
  };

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
    const call = await invoke({ repo: cwdFor(member), member, prompt, timeoutSeconds });
    saveTurn(member.name, round, prompt, call);
    const said = parseDirectives(call.text);
    const summary = [...said].reverse().find((d) => d.kind === 'done');
    store.recordTurn(
      runId,
      member.name,
      round,
      call.exitCode,
      call.error,
      startedAt,
      summary && summary.kind === 'done' ? summary.summary : null,
    );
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
        case 'msg': {
          if (d.to !== 'human' && !config.members.some((m) => m.name === d.to)) {
            step(member.name, dim(`→ unknown "${d.to}", dropped`));
            break;
          }
          store.send(runId, member.name, d.to, d.body, d.taskId);
          step(member.name, dim(`→ ${d.to}${d.taskId ? ` #${d.taskId}` : ''}`));
          break;
        }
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
        others: recap(),
        worktree: treeFor(member) ? { branch: treeFor(member)!.branch, path: treeFor(member)!.path } : undefined,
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
          others: recap(),
          worktree: treeFor(member) ? { branch: treeFor(member)!.branch, path: treeFor(member)!.path } : undefined,
        });
        const call = await takeTurn(member, round, prompt);
        store.markRead(unread.map((m) => m.id));
        apply(member, call.text);
      }),
    );
  }

  const tasks = store.listTasks(runId);
  const messages = store.messages(runId);
  const questionsForHuman = store.questionsForHuman(runId);
  if (worktrees.length) {
    const committed = commitWorktrees(repo, worktrees, runId);
    for (const c of committed) step(c.member, dim(c.committed ? 'changes committed on its branch' : 'no changes'));
  }

  const branchDiffs = worktrees.map((w) => diffBranch(repo, w.base, w.branch, w.member));
  const report = buildReport({
    goal,
    tasks,
    messages,
    questions: questionsForHuman,
    members: config.members,
    rounds,
    repo,
    branchDiffs,
  });
  const reportPath = join(dir, 'report.md');
  writeFileSync(reportPath, report);
  writeFileSync(
    join(dir, 'run.json'),
    JSON.stringify({ runId, goal, rounds, members: config.members, tasks, messages, failures }, null, 2),
  );

  store.finishRun(runId, failures.length === config.members.length ? 'failed' : 'done', report);
  store.close();

  return { runId, dir, reportPath, tasks, messages, failures, rounds, worktrees };
}
