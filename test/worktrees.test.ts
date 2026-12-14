import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTeam } from '../src/run.ts';
import { branchExists, landBranches } from '../src/worktrees.ts';
import type { Config } from '../src/config.ts';

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Each member writes a file named after itself, so isolation is observable.
const WRITES =
  "printf 'x\\n' > \"$CREW_MEMBER.txt\"; printf '%s\\n' '```crew' 'task add: own a file' 'done: wrote my file' '```'";

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  git(dir, 'init', '-q', '.');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

const config: Config = {
  members: [
    { name: 'ana', provider: 'custom', command: WRITES },
    { name: 'bruno', provider: 'custom', command: WRITES },
  ],
  worktrees: true,
  limits: { maxTurns: 1, timeoutSeconds: 30 },
};

test('worktrees give each peer its own branch and land into the checkout', async () => {
  const dir = makeRepo();
  const result = await runTeam({ repo: dir, goal: 'write a file each', config });

  assert.equal(result.worktrees.length, 2);
  for (const worktree of result.worktrees) {
    assert.ok(branchExists(dir, worktree.branch), `${worktree.branch} should exist`);
    assert.ok(existsSync(join(worktree.path, `${worktree.member}.txt`)), 'the file lands in the worktree');
    assert.ok(!existsSync(join(dir, `${worktree.member}.txt`)), 'and not in the main checkout');
    assert.ok(worktree.path.startsWith(join(dir, '.crew', 'worktrees')));
  }

  const [ana, bruno] = result.worktrees;
  assert.ok(!existsSync(join(ana.path, 'bruno.txt')));
  assert.ok(!existsSync(join(bruno.path, 'ana.txt')));

  const landed = landBranches(dir, result.worktrees);
  assert.ok(
    landed.every((r) => r.ok),
    JSON.stringify(landed),
  );
  assert.ok(existsSync(join(dir, 'ana.txt')));
  assert.ok(existsSync(join(dir, 'bruno.txt')));
});

test('the report lists the branches and .crew stays out of git', async () => {
  const dir = makeRepo();
  const result = await runTeam({ repo: dir, goal: 'write a file each', config });

  const report = execFileSync('cat', [result.reportPath], { encoding: 'utf8' });
  assert.match(report, /## Branches/);
  assert.match(report, /crew\/.+\/ana/);
  assert.match(report, /Land them with `crew land`/);

  const ignored = execFileSync('git', ['check-ignore', '-v', '.crew'], { cwd: dir, encoding: 'utf8' });
  assert.match(ignored, /\.crew/);
});

test('without worktrees everybody shares the checkout', async () => {
  const dir = makeRepo();
  const result = await runTeam({ repo: dir, goal: 'write a file each', config: { ...config, worktrees: false } });

  assert.equal(result.worktrees.length, 0);
  assert.ok(existsSync(join(dir, 'ana.txt')));
  assert.ok(existsSync(join(dir, 'bruno.txt')));
});

test('a commit hook that rejects a branch costs that branch, not the report', async () => {
  const dir = makeRepo();
  // Worktrees share the repo's hooks: this one rejects every commit.
  writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "lint failed" >&2\nexit 1\n', { mode: 0o755 });
  const result = await runTeam({ repo: dir, goal: 'write a file each', config });

  assert.ok(existsSync(result.reportPath), 'the run still wrote its report');
  for (const worktree of result.worktrees) {
    assert.ok(existsSync(join(worktree.path, `${worktree.member}.txt`)), 'the work stays in the worktree, uncommitted');
  }
});
