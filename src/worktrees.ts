import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * One git worktree per member, so two peers can edit the same file without
 * fighting over the working tree. Each gets a branch; the human lands them.
 */

export type MemberWorktree = {
  member: string;
  path: string;
  branch: string;
  base: string;
};

const git = (repo: string, args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function isGitRepo(repo: string) {
  try {
    return git(repo, ['rev-parse', '--is-inside-work-tree']) === 'true';
  } catch {
    return false;
  }
}

export function headCommit(repo: string) {
  return git(repo, ['rev-parse', 'HEAD']);
}

export function branchExists(repo: string, branch: string) {
  try {
    git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** `.crew/worktrees/<run>/<member>` keeps the copies inside the project but ignored. */
export function worktreePath(repo: string, runId: string, member: string) {
  return join(repo, '.crew', 'worktrees', runId, member);
}

export function createWorktrees(repo: string, runId: string, members: string[], base: string): MemberWorktree[] {
  const created: MemberWorktree[] = [];
  for (const member of members) {
    const path = worktreePath(repo, runId, member);
    const branch = `crew/${runId}/${member}`;
    git(repo, ['worktree', 'add', '-b', branch, path, base]);
    created.push({ member, path, branch, base });
  }
  return created;
}

export function removeWorktrees(repo: string, list: MemberWorktree[]) {
  for (const worktree of list) {
    try {
      git(repo, ['worktree', 'remove', '--force', worktree.path]);
    } catch {
      /* already gone */
    }
  }
  try {
    git(repo, ['worktree', 'prune']);
  } catch {
    /* nothing to prune */
  }
}

/** Commits whatever a peer left uncommitted, so its branch has something to land. */
export function commitWorktrees(
  repo: string,
  list: MemberWorktree[],
  runId: string,
): Array<{ member: string; committed: boolean; error?: string }> {
  const out: Array<{ member: string; committed: boolean; error?: string }> = [];
  for (const worktree of list) {
    // `crew land --clean` removes the folders while the run still lists them.
    if (!existsSync(worktree.path)) {
      out.push({ member: worktree.member, committed: false, error: 'its worktree is gone' });
      continue;
    }
    // A rejecting commit hook, or signing with no key, must not cost the run its report.
    try {
      out.push(commitOne(worktree, runId));
    } catch (error) {
      const message = (error as { stderr?: string }).stderr?.trim() || (error instanceof Error ? error.message : String(error));
      out.push({ member: worktree.member, committed: false, error: message.split('\n').slice(-3).join(' ') });
    }
  }
  return out;
}

function commitOne(worktree: MemberWorktree, runId: string) {
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: worktree.path, encoding: 'utf8' }).trim();
  if (!dirty) return { member: worktree.member, committed: false };
  execFileSync('git', ['add', '-A'], { cwd: worktree.path, encoding: 'utf8' });
  execFileSync(
    'git',
    [
      '-c',
      `user.name=${worktree.member}`,
      '-c',
      `user.email=${worktree.member}@crew.local`,
      'commit',
      '-qm',
      `crew: ${worktree.member} on ${runId}`,
    ],
    { cwd: worktree.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return { member: worktree.member, committed: true };
}

export type BranchDiff = { member: string; branch: string; stat: string };

export function diffBranch(repo: string, base: string, branch: string, member: string): BranchDiff {
  const stat = branchExists(repo, branch) ? git(repo, ['diff', '--stat', `${base}..${branch}`]) : '';
  return { member, branch, stat };
}

export type LandResult = { member: string; branch: string; ok: boolean; error?: string };

/**
 * Merges each member branch into the current branch, one at a time. A conflict
 * stops that branch, not the others: it is reported and the merge is aborted so
 * the tree stays usable.
 */
export function landBranches(repo: string, list: MemberWorktree[]): LandResult[] {
  const results: LandResult[] = [];
  for (const worktree of list) {
    if (!branchExists(repo, worktree.branch)) {
      results.push({ member: worktree.member, branch: worktree.branch, ok: false, error: 'branch is gone' });
      continue;
    }
    try {
      git(repo, ['merge', '--no-edit', worktree.branch]);
      results.push({ member: worktree.member, branch: worktree.branch, ok: true });
    } catch (error) {
      try {
        git(repo, ['merge', '--abort']);
      } catch {
        /* nothing to abort */
      }
      const message = error instanceof Error ? error.message.split('\n').slice(0, 3).join(' ').slice(0, 240) : 'merge failed';
      results.push({ member: worktree.member, branch: worktree.branch, ok: false, error: message });
    }
  }
  return results;
}

/** Adds `.crew/` to .gitignore when the project has none, so worktrees stay out of git. */
export function ensureCrewIgnored(repo: string) {
  const ignore = join(repo, '.gitignore');
  if (!existsSync(ignore)) {
    writeFileSync(ignore, '.crew/\n');
    return;
  }
  const current = readFileSync(ignore, 'utf8');
  if (!current.split('\n').some((line) => line.trim() === '.crew/')) {
    writeFileSync(ignore, current + (current.endsWith('\n') ? '' : '\n') + '.crew/\n');
  }
}
