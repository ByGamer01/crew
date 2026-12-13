import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store, type RunMode, type UsageTotals } from './db.ts';
import { parseDirectives } from './protocol.ts';
import type { MemberConfig, RunOptions } from './config.ts';
import { peerPrompt, renderBoard, renderInbox } from './prompt.ts';
import { invoke, type Call } from './invoke.ts';
import { describeUsage, getProvider } from './providers.ts';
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
  /** Tokens and dollars the run cost, as the CLIs reported them. */
  spend: UsageTotals;
  /** True when the run stopped because it hit `limits.maxUsd` / `--budget`. */
  budgetHit: boolean;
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
  const budgetUsd = options.maxUsd ?? config.limits?.maxUsd ?? null;

  if (!config.members.length) throw new Error('the team has no members');

  // Effort is the cheapest lever a member has, so a typo should not reach the
  // CLI and look like a provider failure.
  for (const member of config.members) {
    if (!member.effort) continue;
    const provider = getProvider(member.provider);
    if (provider?.efforts?.length && !provider.efforts.includes(member.effort)) {
      throw new Error(`${member.name}: effort "${member.effort}" is not one of ${provider.efforts.join(', ')} for ${provider.id}`);
    }
  }

  const useWorktrees = options.worktrees ?? config.worktrees ?? false;
  if (useWorktrees && !isGitRepo(repo)) throw new Error('worktrees need a git repository with at least one commit');

  const runId = uniqueRunId();
  const dir = join(repo, '.crew', 'runs', runId);
  const turnsDir = join(dir, 'turns');
  mkdirSync(turnsDir, { recursive: true });

  const store = new Store(join(repo, '.crew', 'crew.db'));
  store.createRun(runId, goal, options.mode ?? 'work');

  try {

    for (const m of config.members) {
      store.addMember(runId, { name: m.name, provider: m.provider, model: m.model ?? null, role: m.role ?? null });
      step(m.name, dim(`${m.provider}${m.role ? ` · ${m.role}` : ''}`));
    }

    let worktrees: MemberWorktree[] = [];
    if (useWorktrees) {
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
    /** Provider conversation per member: the agent keeps its context instead of re-reading everything. */
    const sessions = new Map<string, string>();
    /** The last recap each member saw, so a round does not repeat what it already read. */
    const seenRecap = new Map<string, Map<string, string>>();
    /** What each member's last call cost, to price the next one before starting it. */
    const lastCost = new Map<string, number>();
    /** The mode each member was last prompted with, to announce switches in the next prompt. */
    const lastModeSent = new Map<string, RunMode>();
    let spentUsd = 0;
    let budgetHit = false;
    let rounds = 0;

    const overBudget = () => budgetUsd !== null && spentUsd >= budgetUsd;

    const noteBudgetHit = () => {
      if (budgetHit) return;
      budgetHit = true;
      warn(`budget of $${budgetUsd?.toFixed(2)} reached; no new calls`);
    };

    /**
     * A cap checked after the call is a cap you have already broken: a member
     * that cost $1.30 five times over a $5 budget stops at $6.50. So the next
     * call is priced with what that member's last call cost, and a call expected
     * to cross the line never starts. The first call has no history to price, so
     * it runs unless the budget is already spent.
     */
    const wouldOverspend = (member: MemberConfig) => {
      if (budgetUsd === null) return false;
      const expected = lastCost.get(member.name);
      if (expected === undefined) {
        if (spentUsd < budgetUsd) return false;
        noteBudgetHit();
        return true;
      }
      if (spentUsd + expected <= budgetUsd) return false;
      noteBudgetHit();
      return true;
    };

    const recap = () => {
      const last = store.lastSummaries(runId);
      return config.members
        .filter((m) => last.has(m.name))
        .map((m) => ({ name: m.name, text: last.get(m.name) as string }));
    };

    const freshRecap = (name: string) => {
      const seen = seenRecap.get(name);
      return recap().filter((other) => !seen || seen.get(other.name) !== other.text);
    };

    const rememberRecap = (name: string, others: Array<{ name: string; text: string }>) => {
      const seen = seenRecap.get(name) ?? new Map<string, string>();
      for (const other of others) seen.set(other.name, other.text);
      seenRecap.set(name, seen);
    };

    /** Everything a member needs this round, built once so the turn and the bookkeeping agree. */
    const promptFor = (member: MemberConfig, round: number) => {
      const unread = round === 0 ? [] : store.unreadFor(runId, member.name);
      const mine = round === 0 ? [] : store.openTasksFor(runId, member.name);
      const others = freshRecap(member.name);
      const tree = treeFor(member);
      // A resumed session already carries the rules; repeating them is paid input.
      const resumes = sessions.has(member.name) && getProvider(member.provider)?.resumable === true;
      // The mode is read fresh every round: the human can switch it live (crew
      // mode, the app) and the next prompt in the same conversation picks it up.
      const mode = (store.getRun(runId)?.mode ?? 'work') as RunMode;
      const modeChanged = lastModeSent.get(member.name) !== undefined && lastModeSent.get(member.name) !== mode;
      lastModeSent.set(member.name, mode);
      return {
        unread,
        others,
        prompt: peerPrompt({
          config,
          goal,
          member,
          board: renderBoard(store, runId),
          inbox: renderInbox(unread),
          mine: mine.map((t) => `- #${t.id} ${t.title}`).join('\n'),
          round,
          maxTurns,
          others,
          worktree: tree ? { branch: tree.branch, path: tree.path } : undefined,
          rules: !resumes,
          mode,
          modeChanged,
        }),
      };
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

    const takeTurn = async (
      member: MemberConfig,
      round: number,
      prompt: string,
      others: Array<{ name: string; text: string }> = [],
    ) => {
      const startedAt = new Date().toISOString();
      step(member.name, dim(`round ${round}…`));
      const call = await invoke({
        repo: cwdFor(member),
        member,
        prompt,
        timeoutSeconds,
        session: sessions.get(member.name) ?? null,
      });
      rememberRecap(member.name, others);
      if (call.session) sessions.set(member.name, call.session);
      if (call.usage) {
        store.recordUsage(runId, member.name, call.usage);
        if (call.usage.costUsd !== null) {
          spentUsd += call.usage.costUsd;
          lastCost.set(member.name, call.usage.costUsd);
        }
        step(member.name, dim(describeUsage(call.usage)));
      }
      if (overBudget()) noteBudgetHit();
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
        if (wouldOverspend(member)) return;
        const built = promptFor(member, 0);
        const call = await takeTurn(member, 0, built.prompt, built.others);
        // A failed call is not a protocol breach: the member is called again.
        if (!call.error) apply(member, call.text);
      }),
    ).then(reportRejected);

    if (!store.listTasks(runId).length) {
      warn('nobody wrote a task on the board; falling back to the goal, unclaimed');
      store.addTask(runId, goal, null);
    }

    // Rounds: peers work in parallel, then read what arrived.
    for (let round = 1; round <= maxTurns; round++) {
      if (overBudget()) break;
      const tasks = store.listTasks(runId).filter((t) => t.status === 'open');
      // Mail alone does not keep a run alive: rounds exist to move the board, and
      // two peers answering each other would otherwise never stop.
      if (!tasks.length) break;

      const unclaimed = store.unclaimedTasks(runId).length;
      // A peer with no mail, nothing of its own and nothing free to claim has no
      // reason to cost a call: an idle seat stays quiet instead of being woken to
      // say it has nothing to say.
      const active = config.members.filter((m) => {
        if (muted.has(m.name)) return false;
        const unread = store.unreadFor(runId, m.name).length;
        const mine = store.openTasksFor(runId, m.name).length;
        return unread > 0 || mine > 0 || unclaimed > 0;
      });
      if (!active.length) break;
      rounds = round;

      await Promise.allSettled(
        active.map(async (member) => {
          // The budget can run out between two peers of the same round.
          if (overBudget() || wouldOverspend(member)) return;
          const built = promptFor(member, round);
          const call = await takeTurn(member, round, built.prompt, built.others);
          // Mail stays unread until a call that actually saw it succeeds.
          if (call.error) return;
          store.markRead(built.unread.map((m) => m.id));
          apply(member, call.text);
        }),
      ).then(reportRejected);
    }

    const tasks = store.listTasks(runId);
    const messages = store.messages(runId);
    const spend = store.spend(runId);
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
      spend,
      budgetUsd,
    });
    const reportPath = join(dir, 'report.md');
    writeFileSync(reportPath, report);
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({ runId, goal, rounds, members: config.members, tasks, messages, failures, spend, budgetHit }, null, 2),
    );

    const everyoneFailed = new Set(failures.map((f) => f.member)).size === config.members.length;
    store.finishRun(runId, everyoneFailed ? 'failed' : 'done', report);
    store.close();

    return { runId, dir, reportPath, tasks, messages, failures, rounds, worktrees, spend, budgetHit };  } catch (error) {
    // A run that dies half-way must not stay "running" for `crew say` and the window.
    store.finishRun(runId, 'failed');
    store.close();
    throw error;
  }
}

function reportRejected(results: PromiseSettledResult<unknown>[]) {
  for (const r of results) if (r.status === 'rejected') warn(String(r.reason));
}
