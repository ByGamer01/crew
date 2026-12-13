import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  /**
   * Extra environment for this member's CLI, merged over the parent's. This is
   * how a seat is pointed at a local model: an OpenAI- or Anthropic-compatible
   * server on 127.0.0.1 needs only its base URL, and the CLI keeps working.
   */
  env?: Record<string, string>;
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

/** Only string values reach the child: a number here is a typo, not a secret. */
function cleanEnv(env: unknown, member: string): Record<string, string> | undefined {
  if (env === undefined || env === null) return undefined;
  if (typeof env !== 'object' || Array.isArray(env)) {
    warn(`"env" for ${member} is not an object, ignored`);
    return undefined;
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === 'string') clean[key] = value;
    else warn(`"env.${key}" for ${member} is not a string, ignored`);
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

const RESERVED = ['human', 'all', 'you'];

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
  const seen = new Set<string>();
  for (const member of raw.members) {
    // Names become branch names and mail addresses; "human", "all" and "you" are taken.
    if (!/^[a-z0-9_-]+$/.test(member.name ?? '') || seen.has(member.name) || RESERVED.includes(member.name)) {
      throw new Error(`member name "${member.name}" must be unique, not human/all/you, and use only a-z 0-9 _ -`);
    }
    seen.add(member.name);
    member.env = cleanEnv(member.env, member.name);
  }
  return { members: raw.members, worktrees: raw.worktrees, limits: raw.limits };
}

/** Adds a seat for `provider` to crew.json (creating it), named after the provider. Returns the name. */
export function addMember(repo: string, provider: string): string {
  const path = join(repo, 'crew.json');
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : {};
  const members = Array.isArray(raw.members) ? (raw.members as MemberConfig[]) : [];
  const base = provider.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  let name = RESERVED.includes(base) ? `${base}-1` : base;
  for (let n = 2; members.some((m) => m.name === name); n++) name = `${base}-${n}`;
  members.push({ name, provider });
  writeFileSync(path, JSON.stringify({ ...raw, members }, null, 2) + '\n');
  return name;
}
