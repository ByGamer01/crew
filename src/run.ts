import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store, type RunMode, type UsageTotals } from './db.ts';
import { parseDirectives, replyProse } from './protocol.ts';
import { resolveFlow, type MemberConfig, type RunOptions } from './config.ts';
import { modeSwitched, peerPrompt, renderBoard, renderInbox, type FlowView } from './prompt.ts';
import { invoke, runShell, type Call } from './invoke.ts';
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
  /** True when the human stopped the run: the calls in flight were killed and no new round started. */
  stopped: boolean;
  /** How the project's check ended the last time crew ran it; null when it never ran. */
  check: { command: string; passed: boolean; after: string } | null;
};

function uniqueRunId() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

/**
 * The program is the scrum master: it keeps the board, carries the mail and
 * stops the rounds. It never decides what the work is; the flow decides who
 * is woken when:
 * - peers: everyone reads the repo, then whoever has work, mail or something
 *   free to claim works, in parallel.
 * - lead: the lead alone reads the repo and hands the work out; workers are
 *   woken by what they were given; every result goes back to the lead, who
 *   reviews it in its own conversation and hands out follow-ups.
 * - relay: the members work one after the other in the order given, each
 *   handing over to the next; anything left open is then worked as peers.
 */
export async function runTeam(options: RunOptions): Promise<RunResult> {
  const { repo, config } = options;
  const signal = options.signal;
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

  const store = new Store(join(repo, '.crew', 'crew.db'));
  const resumed = options.resume ? store.getRun(options.resume.runId) : undefined;
  if (options.resume && !resumed) {
    store.close();
    throw new Error(`no run ${options.resume.runId} to continue`);
  }
  let flow: ReturnType<typeof resolveFlow>['flow'];
  let lead: string | null;
  try {
    ({ flow, lead } = resumed ? { flow: resumed.flow, lead: resumed.lead } : resolveFlow(config, options.flow, options.lead));
    // A follow-up nobody in the crew can read would reopen the run for nothing.
    const reader = options.resume?.to && options.resume.to !== 'all' ? options.resume.to : flow === 'lead' ? lead : null;
    if (reader && !config.members.some((m) => m.name === reader)) throw new Error(`${reader} is no longer in crew.json, so nobody would read that`);
  } catch (error) {
    store.close();
    throw error;
  }
  const runId = resumed?.id ?? uniqueRunId();
  const goal = resumed?.goal ?? options.goal;
  const dir = join(repo, '.crew', 'runs', runId);
  const turnsDir = join(dir, 'turns');
  mkdirSync(turnsDir, { recursive: true });

  if (resumed) store.reopenRun(runId);
  else store.createRun(runId, goal, options.mode ?? 'work', flow, lead);

  try {
    /** Provider conversation per member: the agent keeps its context instead of re-reading everything. */
    const sessions = new Map<string, string>();
    if (resumed) {
      for (const m of store.listMembers(runId)) if (m.session) sessions.set(m.name, m.session);
    } else {
      for (const m of config.members) {
        store.addMember(runId, { name: m.name, provider: m.provider, model: m.model ?? null, role: m.role ?? null, effort: m.effort ?? null });
        step(m.name, dim(`${m.provider}${m.role ? ` · ${m.role}` : ''}`));
      }
    }
    if (flow !== 'peers') step('flow', dim(flow === 'lead' ? `${lead} leads` : config.members.map((m) => m.name).join(' → ')));

    let worktrees: MemberWorktree[] = resumed ? store.listWorktrees(runId) : [];
    if (useWorktrees && !resumed) {
      ensureCrewIgnored(repo);
      const base = headCommit(repo);
      worktrees = createWorktrees(repo, runId, config.members.map((m) => m.name), base);
      for (const worktree of worktrees) store.addWorktree(runId, worktree);
      step('worktrees', dim(`${worktrees.length} branches from ${base.slice(0, 7)}`));
    }
    const cwdFor = (member: MemberConfig) => worktrees.find((w) => w.member === member.name)?.path ?? repo;
    const treeFor = (member: MemberConfig) => worktrees.find((w) => w.member === member.name);

    const failures: Array<{ member: string; error: string }> = [];
    /** Not called again in this pass: it ignored the protocol, or its calls keep failing. */
    const muted = new Set<string>();
    /** The rounds each member has failed in since its last good call. */
    const failedRounds = new Map<string, Set<number>>();
    /** A lead that is out hands nothing out: the rest go on as peers. */
    const led = () => flow === 'lead' && !muted.has(lead as string);
    /** The last recap each member saw, so a round does not repeat what it already read. */
    const seenRecap = new Map<string, Map<string, string>>();
    /** What each member's last call cost, to price the next one before starting it. */
    const lastCost = new Map<string, number>();
    /** The mode each member was last prompted with, to announce switches in the next prompt. */
    const lastModeSent = new Map<string, RunMode>();
    // shortcut: the budget is per pass (a start or one follow-up), so a chat that hit it can still be continued; the report shows the whole run's cost.
    let checkBefore: string | null = null;
    const toldBefore = new Set<string>();
    let spentUsd = 0;
    // What the calls still running are expected to cost: a parallel round checks
    // every member before any of them has paid.
    let pending = 0;
    let budgetHit = false;
    let rounds = 0;
    /** Turns already taken in this run, so a continued run numbers on from where it stopped. */
    const offset = resumed ? Math.max(-1, ...store.turns(runId).map((t) => t.n)) : 0;
    // The last round this run may reach: a relay's stages come before its rounds.
    const lastRound = resumed ? offset + maxTurns : flow === 'relay' ? config.members.length + maxTurns - 1 : maxTurns;
    const order = config.members.map((m) => m.name);
    const viewFor = (stage?: number): FlowView =>
      led() ? { kind: 'lead', lead: lead as string } : flow === 'relay' ? { kind: 'relay', order, stage } : { kind: 'peers' };

    const overBudget = () => budgetUsd !== null && spentUsd >= budgetUsd;

    const noteBudgetHit = () => {
      if (budgetHit) return;
      budgetHit = true;
      // A CLI that reports tokens but no price cannot be held to a dollar budget.
      warn(`budget of $${budgetUsd?.toFixed(2)} reached; no new priced calls (members whose CLI reports no price are not limited by it)`);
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
        if (spentUsd + pending < budgetUsd) return false;
        noteBudgetHit();
        return true;
      }
      if (spentUsd + pending + expected <= budgetUsd) return false;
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
    const promptFor = (member: MemberConfig, round: number, stage?: number) => {
      // In round 0 whoever went first may already have written to this member.
      const unread = store.unreadFor(runId, member.name);
      const mine = store.openTasksFor(runId, member.name);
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
          maxTurns: lastRound,
          others,
          flow: viewFor(stage),
          worktree: tree ? { branch: tree.branch, path: tree.path } : undefined,
          rules: !resumes,
          mode,
          modeChanged,
          // Until each member's first turn: a relay's later stages and a lead's workers start after round 0.
          checkBefore: toldBefore.has(member.name) ? null : (toldBefore.add(member.name), checkBefore),
        }),
      };
    };

    const saveTurn = (member: string, round: number, prompt: string, call: Call, part = '') => {
      writeFileSync(
        join(turnsDir, `${member}-${String(round).padStart(2, '0')}${part}.md`),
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

    // A member answering a question while its own turn runs gets a fresh
    // conversation: two calls on one CLI session at once would clobber it.
    const busy = new Set<string>();
    let succeeded = 0;
    const takeTurn = async (
      member: MemberConfig,
      round: number,
      prompt: string,
      others: Array<{ name: string; text: string }> = [],
      /** A second call in the same round: `-answer-<asker>`, or `-after` going on after asking. */
      part = '',
      fallbackSummary: string | null = null,
    ) => {
      // A stopped run starts no new call, from anywhere.
      if (signal?.aborted) return { text: '', session: null, usage: null, error: null, exitCode: null, aborted: true };
      const startedAt = new Date().toISOString();
      step(member.name, dim(`round ${round}…`));
      // An answer before the member's own first turn must not become its conversation:
      // that prompt had no protocol rules, and its real turn would then skip them.
      const own = !busy.has(member.name) && !(part.startsWith('-answer') && !sessions.has(member.name));
      if (own) busy.add(member.name);
      // Read at the call and not with the prompt, so an answer to a teammate is locked too.
      const mode = store.getRun(runId)?.mode;
      if (mode === 'plan' && !getProvider(member.provider)?.readOnly) {
        const note = 'can still change files while planning: its CLI has no read-only mode crew can rely on, so crew only asks it not to.';
        // Once per chat: a run you go on with keeps its messages.
        if (!store.questionsForHuman(runId).some((m) => m.from_name === member.name && m.body === note)) {
          warn(`${member.name} ${note}`);
          store.send(runId, member.name, 'human', note);
        }
      }
      // Reserved before the first await, so the next member checked this round sees it.
      const hold = lastCost.get(member.name) ?? 0;
      pending += hold;
      const call = await invoke({
        repo: cwdFor(member),
        member,
        prompt,
        timeoutSeconds,
        session: own ? (sessions.get(member.name) ?? null) : null,
        mode,
        signal,
      }).finally(() => {
        pending -= hold;
        if (own) busy.delete(member.name);
      });
      // A call killed by the stop is not a turn: its partial reply is kept as a transcript, nothing else.
      if (call.aborted) {
        saveTurn(member.name, round, prompt, call, part);
        return call;
      }
      rememberRecap(member.name, others);
      if (call.session && own) {
        sessions.set(member.name, call.session);
        store.saveSession(runId, member.name, call.session);
      }
      if (call.usage) {
        store.recordUsage(runId, member.name, call.usage);
        if (call.usage.costUsd !== null) {
          spentUsd += call.usage.costUsd;
          lastCost.set(member.name, call.usage.costUsd);
        }
        step(member.name, dim(describeUsage(call.usage)));
      }
      if (overBudget()) noteBudgetHit();
      saveTurn(member.name, round, prompt, call, part);
      const said = parseDirectives(call.text);
      const summary = [...said].reverse().find((d) => d.kind === 'done') ?? (fallbackSummary ? { kind: 'done' as const, summary: fallbackSummary } : undefined);
      store.recordTurn(
        runId,
        member.name,
        round,
        call.exitCode,
        call.error,
        startedAt,
        summary && summary.kind === 'done' ? summary.summary : null,
        call.error ? null : replyProse(call.text) || null,
      );
      store.bumpTurns(runId, member.name);
      if (call.error) {
        failures.push({ member: member.name, error: call.error });
        failedRounds.set(member.name, (failedRounds.get(member.name) ?? new Set<number>()).add(round));
        warn(`${member.name}: ${call.error}`);
      } else {
        succeeded++;
        failedRounds.delete(member.name);
      }
      return call;
    };

    /** Tasks closed since the check last ran. */
    const closedNow: Array<{ id: number; by: MemberConfig; author: string | null }> = [];

    /** Who gets a task handed to `name`: that teammate, or the giver when it is not in the crew or takes no more turns. */
    const taker = (giver: string, name: string | null | undefined) => {
      if (!name || name === giver) return giver;
      if (config.members.some((m) => m.name === name) && !muted.has(name)) return name;
      step(giver, dim(`"${name}" is not in the crew or is out of this run; the task stays with ${giver}`));
      return giver;
    };

    /** Applies a reply's directives and returns the questions it asks teammates. */
    const apply = (member: MemberConfig, text: string) => {
      const directives = parseDirectives(text);
      const asks: Array<{ to: string; question: string }> = [];
      if (!directives.length) {
        muted.add(member.name);
        warn(`${member.name} ignored the protocol; not calling it again`);
        return asks;
      }
      let lastAdded: number | null = null;
      for (const d of directives) {
        switch (d.kind) {
          case 'task-add': {
            const owner = d.unowned ? null : taker(member.name, d.for);
            // Only a task already on this board can be waited for, which also rules out cycles.
            let after = d.after ?? null;
            if (after !== null && !store.getTask(runId, after)) {
              step(member.name, dim(`#${after} does not exist; "${d.title}" does not wait`));
              after = null;
            }
            const id = store.addTask(runId, d.title, owner, member.name, owner !== null && owner !== member.name, after);
            lastAdded = id;
            if (after !== null) step(member.name, dim(`#${id} waits for #${after}`));
            step(member.name, dim(owner && owner !== member.name ? `→ ${owner}: ${d.title}` : `added task${owner ? '' : ' (unowned)'}: ${d.title}`));
            break;
          }
          case 'task-claim': {
            const owner = taker(member.name, d.for);
            if (store.claimTask(runId, d.id, owner)) step(member.name, dim(owner === member.name ? `claimed #${d.id}` : `→ ${owner}: #${d.id}`));
            else if (store.waitsFor(runId, d.id) !== null) step(member.name, dim(`#${d.id} waits for #${store.waitsFor(runId, d.id)}`));
            else step(member.name, dim(`could not claim #${d.id} (already taken or closed)`));
            break;
          }
          case 'task-drop': {
            if (store.dropTask(runId, d.id, d.reason, member.name)) {
              step(member.name, dim(`dropped #${d.id}${d.reason ? `: ${d.reason}` : ''}`));
              // Whoever wrote it and whoever was working it both hear, not just the author.
              const task = store.getTask(runId, d.id);
              for (const name of new Set([task?.author, task?.assignee])) {
                if (name && name !== member.name && config.members.some((m) => m.name === name)) {
                  store.send(runId, member.name, name, `dropped #${d.id}${d.reason ? `: ${d.reason}` : ''}`, d.id);
                }
              }
            } else step(member.name, dim(`could not drop #${d.id} (closed, or neither yours nor written by you)`));
            break;
          }
          case 'task-done': {
            if (d.id === null) {
              if (lastAdded === null) {
                step(member.name, dim('`task done:` without an id closes the task added just above it; there was none'));
                break;
              }
              d.id = lastAdded;
            }
            if (!store.getTask(runId, d.id)) step(member.name, dim(`#${d.id} does not exist`));
            else if (store.completeTask(runId, d.id, d.result, member.name)) {
              step(member.name, dim(`closed #${d.id}`));
              closedNow.push({ id: d.id, by: member, author: store.getTask(runId, d.id)?.author ?? null });
              // Whoever wrote the task hears how it ended, so a lead can review it.
              const author = store.getTask(runId, d.id)?.author;
              if (author && author !== member.name && config.members.some((m) => m.name === author)) {
                store.send(runId, member.name, author, `closed #${d.id}: ${d.result}`, d.id);
              }
            }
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
          case 'ask':
            if (d.to === member.name || !config.members.some((m) => m.name === d.to) || muted.has(d.to)) {
              step(member.name, dim(`cannot ask "${d.to}", dropped`));
            } else asks.push({ to: d.to, question: d.question });
            break;
          case 'done':
            break;
        }
      }
      return asks;
    };

    /**
     * "Claude asks Gemini": the teammates asked answer now, each in its own
     * conversation, and the asker goes on in the same round with the answers.
     * Only once per turn, so two members cannot keep asking each other.
     */
    const consult = async (asker: MemberConfig, round: number, asks: Array<{ to: string; question: string }>, prompt: string) => {
      // One after the other, so each answer is priced against what the last one cost.
      const answers: Array<{ to: string; text: string }> = [];
      for (const { to, question } of asks) {
        if (signal?.aborted) return;
        const answer = await (async () => {
          const peer = config.members.find((m) => m.name === to) as MemberConfig;
          if (overBudget() || wouldOverspend(peer)) return { to, text: '(not asked: the budget is spent)' };
          store.markRead([store.send(runId, asker.name, to, question)]);
          const call = await takeTurn(
            peer,
            round,
            [
              `You are ${peer.name}, in a crew working on this repository. Goal: ${goal}`,
              `${asker.name} asks you, and is waiting for your answer before going on:\n\n${question}`,
              `Answer in a few lines. You may read the repository; do not edit files and do not write a crew block: your whole reply goes back to ${asker.name}.`,
            ].join('\n\n'),
            [],
            `-answer-${asker.name}`,
            `answered ${asker.name}`,
          );
          // Stopped mid-answer: no mail goes out and the asker is not woken again.
          if (call.aborted) return null;
          const text = call.error ? `(no answer: ${call.error})` : call.text.replace(/```crew[\s\S]*?```/gi, '').trim() || '(an empty answer)';
          store.markRead([store.send(runId, to, asker.name, text)]);
          return { to, text };
        })();
        if (!answer) return;
        answers.push(answer);
      }
      if (signal?.aborted) return;
      if (overBudget() || wouldOverspend(asker)) return;
      // You may have switched the mode while the answers came; the prompt it goes on from still asks for the old one.
      const mode = (store.getRun(runId)?.mode ?? 'work') as RunMode;
      const switched = mode === lastModeSent.get(asker.name) ? '' : `\n\n${modeSwitched[mode]}`;
      const replies = `Answers to what you asked:\n${answers.map((a) => `- ${a.to}: ${a.text}`).join('\n')}${switched}\n\nGo on with your turn using them, then end with exactly one crew block. You cannot ask again this round.`;
      // A CLI that cannot resume does not remember its first call, so it gets that prompt again.
      // Nor does one still busy answering a teammate: that call gets a fresh conversation.
      const resumes = sessions.has(asker.name) && getProvider(asker.provider)?.resumable === true && !busy.has(asker.name);
      const call = await takeTurn(asker, round, resumes ? replies : `${prompt}\n\n${replies}`, [], '-after');
      if (call.aborted) return;
      if (!call.error) apply(asker, call.text);
    };

    /**
     * The agents may not be allowed to run commands, so crew runs the project's
     * own check for them after a round that closed tasks. A failure reopens those
     * tasks for whoever closed them, with the output; the author hears either way.
     */
    /** The check's failure output, or null when it passes. */
    const check = (cwd: string) =>
      runShell(config.check as string, cwd, timeoutSeconds * 1000, signal).then(({ ok, output, aborted }) =>
        // A check killed by the stop gives no verdict; the caller sees the aborted signal.
        aborted || ok ? null : output.trim().split('\n').slice(-40).join('\n') || 'failed with no output',
      );
    // A check that keeps failing for reasons outside the task (a broken test
    // elsewhere, a typo in the command) must not reopen it forever.
    const MAX_REOPENS = 2;
    let lastCheck: { command: string; passed: boolean; after: string } | null = null;
    const reopens = new Map<number, number>();

    const runCheck = async () => {
      const command = config.check;
      // A stopped run starts no new command.
      if (!command || !closedNow.length || signal?.aborted) return;
      const closed = closedNow.splice(0);
      // With worktrees the check runs once per checkout; it passed only if it passed in every one.
      const verdict = { command, passed: true, after: closed.map((c) => `#${c.id}`).join(', ') };
      let stopped = false;
      for (const cwd of new Set(closed.map((c) => cwdFor(c.by)))) {
        if (signal?.aborted) {
          stopped = true;
          break;
        }
        const here = closed.filter((c) => cwdFor(c.by) === cwd);
        const ids = here.map((c) => `#${c.id}`).join(', ');
        const failed = await check(cwd);
        // A check killed mid-run is not a verdict: it reopens nothing and records nothing.
        if (signal?.aborted) {
          stopped = true;
          break;
        }
        if (failed) verdict.passed = false;
        step('check', failed ? `\`${command}\` failed after ${ids}` : dim(`\`${command}\` passed after ${ids}`));
        for (const c of here) {
          const reopen = failed !== null && (reopens.get(c.id) ?? 0) < MAX_REOPENS;
          if (reopen) {
            reopens.set(c.id, (reopens.get(c.id) ?? 0) + 1);
            store.reopenTask(runId, c.id, c.by.name);
          }
          const note = !failed
            ? `\`${command}\` passed after #${c.id} was closed.`
            : reopen
              ? `\`${command}\` failed after #${c.id} was closed, so it is open again for ${c.by.name}:\n${failed}`
              : `\`${command}\` still fails after #${c.id} was closed ${MAX_REOPENS + 1} times; it stays closed for a human to look at:\n${failed}`;
          const to = new Set([...(failed ? [c.by.name] : []), ...(c.author && c.author !== c.by.name ? [c.author] : [])]);
          for (const name of to) if (config.members.some((m) => m.name === name)) store.send(runId, 'check', name, note, c.id);
        }
      }
      // The verdict is kept only when every checkout ran; a stopped check leaves the last complete one.
      if (stopped) return;
      lastCheck = verdict;
      store.setCheck(runId, lastCheck.passed);
    };

    // One failed round can be a hiccup; waiting for a third would leave nobody time to do the work in the default four.
    const MAX_FAILED_ROUNDS = 2;

    /**
     * A member whose calls keep failing (its plan ran out, its sign-in expired) is not called again in this
     * pass, and its open tasks go back on the board: the lead hands them out again, or whoever wants them
     * takes them. When nobody's calls get through, the trouble is not one member's and nothing moves.
     */
    const handOver = () => {
      // A member not called yet in this pass counts as working: only calling it tells.
      if (!config.members.some((m) => !muted.has(m.name) && !failedRounds.has(m.name))) return;
      const out = order.filter((name) => !muted.has(name) && (failedRounds.get(name)?.size ?? 0) >= MAX_FAILED_ROUNDS);
      for (const name of out) muted.add(name);
      for (const name of out) {
        const freed = store.releaseTasks(runId, name).map((t) => `#${t.id} ${t.title}`);
        const why = failures.findLast((f) => f.member === name)?.error.split('\n').at(-1);
        const note = `cannot go on (${why}). crew does not call it again until this run is continued.${freed.length ? ` Its open tasks went back on the board: ${freed.join('; ')}.` : ''}`;
        warn(`${name} ${note}`);
        store.send(runId, name, 'human', note);
        if (led()) {
          store.send(runId, name, lead as string, note);
        } else if (freed.length) {
          // Mail wakes its reader, so peers only hear of it when there is something to take.
          for (const peer of order) if (!muted.has(peer)) store.send(runId, name, peer, `${note} Take what fits you with \`task claim <id>\`.`);
        }
      }
    };

    const turn = async (member: MemberConfig, round: number, stage?: number) => {
      // The budget can run out, or the human can stop, between two members of the same round.
      if (signal?.aborted) return;
      if (overBudget() || wouldOverspend(member)) return;
      const built = promptFor(member, round, stage);
      const call = await takeTurn(member, round, built.prompt, built.others);
      // A failed or stopped call is not a protocol breach, and its mail stays unread for the next one.
      if (call.aborted || call.error) return;
      store.markRead(built.unread.map((m) => m.id));
      const asks = apply(member, call.text);
      if (asks.length) await consult(member, round, asks, built.prompt);
    };
    const parallel = (members: MemberConfig[], round: number) =>
      Promise.allSettled(members.map((m) => turn(m, round))).then(reportRejected);
    const leader = config.members.find((m) => m.name === lead);

    // A check that already fails is news for the first round: the team should not take it for its own.
    if (!resumed && config.check && !signal?.aborted) {
      checkBefore = await check(repo);
      if (checkBefore) step('check', dim(`\`${config.check}\` already fails before the run; the first round is told`));
    }

    let next = offset + 1;
    if (resumed) {
      const { message, to } = options.resume!;
      // A follow-up goes where it was sent; in a lead run "everyone" means the lead.
      const recipients = to && to !== 'all' ? [to] : flow === 'lead' ? [lead as string] : order;
      store.say(runId, recipients, message);
    } else if (flow === 'relay') {
      // Each stage reads what the stage before handed over, then hands over in turn.
      for (const [stage, member] of config.members.entries()) {
        if (signal?.aborted) break;
        await turn(member, stage, stage);
      }
      next = config.members.length;
      rounds = next;
    } else {
      // Round 0: the lead alone, or everybody, reads the repo and writes the work on the board.
      // Working peers started together each wrote down the whole goal, blind to the others:
      // the first one splits it, and the rest start from that board.
      const [opener, ...rest] = config.members;
      if (flow === 'lead') {
        if (!signal?.aborted) await parallel([leader as MemberConfig], 0);
      } else if (store.getRun(runId)?.mode !== 'plan' && rest.length) {
        if (!signal?.aborted) await turn(opener, 0);
        if (!signal?.aborted) await parallel(rest, 0);
      } else if (!signal?.aborted) await parallel(config.members, 0);
      rounds = 1;
      if (!signal?.aborted && !store.listTasks(runId).length) {
        // Everyone answered and nobody wrote work: the message asked for none ("hola", a question), so their
        // replies are the answer and the empty board ends the run. A failed or off-protocol turn keeps the old net.
        if (!failures.length && !muted.size) step('crew', dim('nobody wrote a task: the replies answer the message'));
        else {
          warn(`nobody wrote a task on the board; falling back to the goal${flow === 'lead' ? `, for ${lead}` : ', unclaimed'}`);
          store.addTask(runId, goal, flow === 'lead' ? (lead as string) : null);
        }
      }
    }
    await runCheck();

    for (let round = next; round < next + maxTurns; round++) {
      if (overBudget() || signal?.aborted) break;
      // What you write to a member that is out, and to nobody else, has no reader left in this pass: it goes on the board.
      const yours = store.messages(runId, -1).filter((m) => m.from_name === 'you');
      for (const m of yours) {
        // A message to everyone is stored once per reader, all under one timestamp.
        const shared = yours.some((o) => o.id !== m.id && o.created_at === m.created_at && o.body === m.body);
        if (m.read || shared || !muted.has(m.to_name)) continue;
        store.addTask(runId, m.body, null);
        store.markRead([m.id]);
      }
      const open = store.listTasks(runId).filter((t) => t.status === 'open');
      const unclaimed = store.unclaimedTasks(runId).length;
      const waiting = (m: MemberConfig) => store.unreadFor(runId, m.name).length > 0;
      const owns = (m: MemberConfig) => store.openTasksFor(runId, m.name).length > 0;
      // Mail alone does not keep a run alive: rounds exist to move the board, and
      // two peers answering each other would otherwise never stop. The exceptions:
      // a lead reviewing what came back, and a human who just wrote in.
      const reviewing = leader && led() && waiting(leader);
      const firstFollowUp = resumed && round === next;
      if (!open.length && !reviewing && !firstFollowUp) break;

      // A member with no mail, nothing of its own and nothing it may take has no
      // reason to cost a call: an idle seat stays quiet.
      const active = config.members.filter((m) => {
        if (muted.has(m.name)) return false;
        if (waiting(m) || owns(m)) return true;
        // In a lead run only the lead hands out what nobody was given.
        return unclaimed > 0 && (!led() || m.name === lead);
      });
      if (!active.length) break;
      // Every round with calls counts, the first look included; a continued run counts its own.
      rounds = round - offset + (resumed ? 0 : 1);
      await parallel(active, round);
      handOver();
      await runCheck();
    }

    // Stopped means the human asked: the calls in flight were killed and no new round started.
    const stopped = signal?.aborted ?? false;
    if (stopped) step('crew', dim('stopped on request'));
    const tasks = store.listTasks(runId);
    const messages = store.messages(runId);
    const spend = store.spend(runId);
    const questionsForHuman = store.questionsForHuman(runId);
    if (worktrees.length) {
      const committed = commitWorktrees(repo, worktrees, runId);
      for (const c of committed) {
        if (c.error) warn(`${c.member}: its changes were not committed (${c.error})`);
        else step(c.member, dim(c.committed ? 'changes committed on its branch' : 'no changes'));
      }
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
      flow,
      lead,
      check: lastCheck,
      stopped,
    });
    const reportPath = join(dir, 'report.md');
    writeFileSync(reportPath, report);
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({ runId, goal, rounds, members: config.members, tasks, messages, failures, spend, budgetHit, stopped }, null, 2),
    );

    // Failed means nobody got a call through, not that each member stumbled once; stopped is the human's call, not a failure.
    const everyoneFailed = failures.length > 0 && succeeded === 0;
    store.finishRun(runId, stopped ? 'stopped' : everyoneFailed ? 'failed' : 'done', report);
    store.close();

    return { runId, dir, reportPath, tasks, messages, failures, rounds, worktrees, spend, budgetHit, stopped, check: lastCheck };  } catch (error) {
    // A run that dies half-way must not stay "running" for `crew say` and the window.
    store.finishRun(runId, options.signal?.aborted ? 'stopped' : 'failed');
    store.close();
    throw error;
  }
}

function reportRejected(results: PromiseSettledResult<unknown>[]) {
  for (const r of results) if (r.status === 'rejected') warn(String(r.reason));
}
