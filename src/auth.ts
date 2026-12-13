import { spawnSync } from 'node:child_process';
import { version, which } from './providers.ts';

/**
 * Whether the CLIs crew drives are signed in, and how to sign them in.
 *
 * crew never holds a credential: each agent CLI keeps its own session, so
 * "connect your AIs" means asking that CLI who it is. Every probe here is the
 * CLI's own status command, and a CLI that does not answer is reported as
 * unknown instead of guessed.
 */

export type ProviderAuth = {
  id: string;
  label: string;
  installed: boolean;
  version: string | null;
  /** true signed in, false not, null when the CLI cannot tell us. */
  signedIn: boolean | null;
  /** Email or account the CLI reports for itself. */
  account: string | null;
  /** Whether crew knows how to drive this CLI's own sign-in. */
  canSignIn: boolean;
  plan: string | null;
  note: string | null;
};

export type Command = { cmd: string; args: string[] };

const TIMEOUT = 8000;

function run(cmd: string, args: string[]): { out: string; code: number } {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: TIMEOUT, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return { out, code: result.status ?? 1 };
}

/** The CLIs print their status as text around JSON; take the object out of it. */
function jsonIn(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1)) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function authStatus(id: string): ProviderAuth {
  const base: ProviderAuth = {
    id,
    label: id,
    installed: false,
    version: null,
    signedIn: null,
    account: null,
    canSignIn: loginCommand(id) !== null,
    plan: null,
    note: null,
  };

  if (id === 'claude') {
    const bin = which('claude');
    if (!bin) return { ...base, label: 'Claude Code', note: 'not installed' };
    const { out } = run(bin, ['auth', 'status']);
    const json = jsonIn(out);
    const signedIn = json ? json.loggedIn === true : null;
    const expires = text(json?.loginExpiresAt);
    return {
      ...base,
      label: 'Claude Code',
      installed: true,
      version: version(bin),
      signedIn,
      account: text(json?.email),
      plan: text(json?.subscriptionType) ?? text(json?.planTier),
      note: signedIn === null ? out.slice(0, 160) || 'no status from the CLI' : expires ? `expires ${expires.slice(0, 10)}` : null,
    };
  }

  if (id === 'agy') {
    const bin = which('agy');
    if (!bin) return { ...base, label: 'Antigravity', note: 'not installed' };
    const { out, code } = run(bin, ['login', '--status']);
    const account = text(out.match(/Signed in as\s+(.+?)\s*(?:\(|$)/i)?.[1]);
    return {
      ...base,
      label: 'Antigravity',
      installed: true,
      version: version(bin),
      signedIn: code === 0 ? true : account ? false : null,
      account: code === 0 ? account : null,
      note: code === 0 ? null : account ? null : out.slice(0, 160) || 'no status from the CLI',
    };
  }

  if (id === 'codex') {
    const bin = which('codex');
    if (!bin) return { ...base, label: 'Codex CLI', note: 'not installed' };
    // `codex login status` is the documented probe; its wording is not stable,
    // so the account is only reported when it matches the "Logged in as" form.
    const { out, code } = run(bin, ['login', 'status']);
    const account = text(out.match(/logged in (?:as|with)\s+(.+?)(?:\s|$)/i)?.[1]);
    return {
      ...base,
      label: 'Codex CLI',
      installed: true,
      version: version(bin),
      signedIn: code === 0 ? true : account ? false : null,
      account: code === 0 ? account : null,
      note: code === 0 ? null : out.slice(0, 160) || 'no status from the CLI',
    };
  }

  if (id === 'ollama') {
    const bin = which('ollama');
    if (!bin) return { ...base, label: 'Ollama', note: 'not installed' };
    return { ...base, label: 'Ollama', installed: true, version: version(bin), note: 'local models, no account' };
  }

  return { ...base, note: 'your own command, crew cannot check it' };
}

/** The command that signs a provider in. null when it has no sign-in. */
export function loginCommand(id: string): Command | null {
  if (id === 'claude') return { cmd: 'claude', args: ['auth', 'login'] };
  // --no-browser prints the URL and reads the code from stdin, which is the
  // only shape an app can drive without a terminal.
  if (id === 'agy') return { cmd: 'agy', args: ['login', '--no-browser'] };
  if (id === 'codex') return { cmd: 'codex', args: ['login'] };
  return null;
}

export function logoutCommand(id: string): Command | null {
  if (id === 'claude') return { cmd: 'claude', args: ['auth', 'logout'] };
  if (id === 'agy') return { cmd: 'agy', args: ['logout'] };
  return null;
}

/**
 * The app asks for this once a second, and every probe is a process, so the
 * answers are cached: a CLI's session does not change between two polls.
 */
const CACHE_MS = 60_000;
let cache: { at: number; list: ProviderAuth[] } | null = null;

export function invalidateAuth() {
  cache = null;
}

/** Every provider crew knows about, with its own answer about being signed in. */
export function authStatuses(force = false): ProviderAuth[] {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.list;
  const list = ['claude', 'agy', 'codex', 'ollama'].map(authStatus);
  cache = { at: Date.now(), list };
  return list;
}

export function signOut(id: string): ProviderAuth {
  const command = logoutCommand(id);
  if (command) run(command.cmd, command.args);
  invalidateAuth();
  return authStatus(id);
}
