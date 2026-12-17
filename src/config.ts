import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Flow, RunMode } from './db.ts';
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
  /** Claude Code only: false leaves your own MCP servers out of this member's calls (on by default). */
  mcp?: boolean;
  /**
   * Claude Code only: false leaves out your own settings (hooks, permissions,
   * plugins) in this member's calls; the project's still apply. On by default.
   */
  userSettings?: boolean;
  /**
   * Extra environment for this member's CLI, merged over the parent's. This is
   * how a seat is pointed at a local model: an OpenAI- or Anthropic-compatible
   * server on 127.0.0.1 needs only its base URL, and the CLI keeps working.
   */
  env?: Record<string, string>;
};

export type Config = {
  members: MemberConfig[];
  /** How the crew organises itself (default `peers`); see Flow. */
  flow?: Flow;
  /** Who leads a `lead` run; defaults to the first member. */
  lead?: string;
  /** Give every member its own git worktree and branch (default off). */
  worktrees?: boolean;
  /** A shell command crew runs after a round in which tasks were closed (e.g. "npm test"); a failure reopens them. */
  check?: string;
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
  /** Overrides crew.json's flow and lead for this run. In `relay`, members run in the order given. */
  flow?: Flow;
  lead?: string;
  /**
   * Take a finished run up again instead of starting one: the same thread,
   * board and agent sessions, woken by a new message from the human.
   */
  resume?: { runId: string; message: string; to?: string };
  /**
   * Stops the run when aborted: the calls in flight are killed with their process
   * trees, no new round, call or check starts, and the run ends `stopped`.
   */
  signal?: AbortSignal;
};

const FLOWS: Flow[] = ['peers', 'lead', 'relay'];

/** The flow and lead a run uses, checked against its members. */
/**
 * crew.json's members as a run had them, for a follow-up: the run's order, and
 * the effort each started with, unless that member moved to another provider
 * since, which may not accept the old level.
 */
export function runConfig(config: Config, rows: Array<{ name: string; provider: string; effort?: string | null }>): Config {
  const efforts = new Map(rows.flatMap((m) => (m.effort ? [[`${m.name}/${m.provider}`, m.effort] as const] : [])));
  return {
    ...config,
    members: rows.flatMap((r) => config.members.filter((m) => m.name === r.name).map((m) => ({ ...m, effort: efforts.get(`${r.name}/${m.provider}`) ?? m.effort }))),
  };
}

export function resolveFlow(config: Config, flow?: Flow, lead?: string): { flow: Flow; lead: string | null } {
  const chosen = flow ?? config.flow ?? 'peers';
  if (!FLOWS.includes(chosen)) throw new Error(`flow "${chosen}" is not one of ${FLOWS.join(', ')}`);
  if (chosen !== 'lead') return { flow: chosen, lead: null };
  const name = lead ?? config.lead ?? config.members[0]?.name;
  if (!config.members.some((m) => m.name === name)) throw new Error(`the lead "${name}" is not in the crew`);
  return { flow: chosen, lead: name };
}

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

// Mail addresses crew itself uses: you, everyone, and the project's check.
const RESERVED = ['human', 'all', 'you', 'check'];

export function loadConfig(repo: string): Config {
  const path = join(repo, 'crew.json');
  if (!existsSync(path)) {
    throw new Error(`No crew.json in ${repo}. Run \`crew init\` first.`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Config & { leader?: string };
  // crew 0.1 named its boss "leader"; that is a lead run now.
  if (raw.leader && !raw.flow) {
    raw.flow = 'lead';
    raw.lead = raw.leader;
  }
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    throw new Error('crew.json has no members.');
  }
  const seen = new Set<string>();
  for (const member of raw.members) {
    // Names become branch names and mail addresses; the RESERVED ones are taken.
    if (!/^[a-z0-9_-]+$/.test(member.name ?? '') || seen.has(member.name) || RESERVED.includes(member.name)) {
      throw new Error(`member name "${member.name}" must be unique, not ${RESERVED.join('/')}, and use only a-z 0-9 _ -`);
    }
    seen.add(member.name);
    member.env = cleanEnv(member.env, member.name);
  }
  if (raw.check !== undefined && (typeof raw.check !== 'string' || !raw.check.trim())) {
    throw new Error('crew.json "check" must be a command, e.g. "npm test".');
  }
  const config: Config = { members: raw.members, worktrees: raw.worktrees, check: raw.check, limits: raw.limits, flow: raw.flow, lead: raw.lead };
  resolveFlow(config);
  return config;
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

/** Sets what the named members may do ("full" may also run commands); the window's permission switch. */
export function setPermission(repo: string, names: string[], permission: 'edits' | 'full'): void {
  const path = join(repo, 'crew.json');
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const members = (Array.isArray(raw.members) ? raw.members : []) as MemberConfig[];
  for (const m of members) {
    if (!names.includes(m.name)) continue;
    if (permission === 'full') m.permission = 'full';
    else delete m.permission; // "edits" is the default, so crew.json stays as short as it was
  }
  writeFileSync(path, JSON.stringify({ ...raw, members }, null, 2) + '\n');
}

/** Loads or leaves out the user's own CLI setup (MCP servers, hooks, plugins) for the named members; the window's switch. */
export function setPersonal(repo: string, names: string[], on: boolean): void {
  const path = join(repo, 'crew.json');
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const members = (Array.isArray(raw.members) ? raw.members : []) as MemberConfig[];
  for (const m of members) {
    if (!names.includes(m.name)) continue;
    if (on) {
      delete m.mcp;
      delete m.userSettings;
    } else Object.assign(m, { mcp: false, userSettings: false });
  }
  writeFileSync(path, JSON.stringify({ ...raw, members }, null, 2) + '\n');
}

/** The project's own test command, when its files make it plain; `crew init` drafts `check` from it. */
export function guessCheck(repo: string): string | undefined {
  const read = (file: string) => (existsSync(join(repo, file)) ? readFileSync(join(repo, file), 'utf8') : null);
  const pkg = read('package.json');
  if (pkg) {
    try {
      const test = (JSON.parse(pkg) as { scripts?: Record<string, string> }).scripts?.test;
      // npm init writes a test script that only fails.
      if (test && !test.includes('no test specified')) return 'npm test';
    } catch {
      // A broken package.json is not ours to report.
    }
  }
  if (read('Cargo.toml') !== null) return 'cargo test';
  if (read('go.mod') !== null) return 'go test ./...';
  if (read('pytest.ini') !== null || read('pyproject.toml')?.includes('[tool.pytest')) return 'pytest';
  return undefined;
}
