import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunMode } from './db.ts';
import { warn } from './ui.ts';

export type MemberConfig = {
  name: string;
  provider: string;
  model?: string;
  role?: string;
  command?: string;
  /** "edits" (default) writes files only; "full" may also run commands. */
  permission?: 'edits' | 'full';
  /** How hard the agent thinks (claude: low…max, agy: none…max). Lower is cheaper. */
  effort?: string;
};

export type Config = {
  members: MemberConfig[];
  /** Give every member its own git worktree and branch (default off). */
  worktrees?: boolean;
  limits?: {
    maxTurns?: number;
    timeoutSeconds?: number;
    /** Stop the run once the agents have spent this many dollars (USD). */
    maxUsd?: number;
  };
};

export type RunOptions = {
  repo: string;
  goal: string;
  config: Config;
  maxTurns?: number;
  timeoutSeconds?: number;
  worktrees?: boolean;
  maxUsd?: number;
  /** First phase of the run; the human can switch it later (see RunMode). */
  mode?: RunMode;
};

export function loadConfig(repo: string): Config {
  const path = join(repo, 'crew.json');
  if (!existsSync(path)) {
    throw new Error(`No crew.json in ${repo}. Run \`crew init\` first.`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Config & { leader?: string };
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    throw new Error('crew.json has no members.');
  }
  if (raw.leader) {
    warn('"leader" is ignored: every member is a peer now, delete the field');
  }
  return { members: raw.members, worktrees: raw.worktrees, limits: raw.limits };
}
