import { spawn, spawnSync } from 'node:child_process';
import { allProviders, getProvider, userProviderSpecs, version, which, type Command } from './providers.ts';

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
  plan: string | null;
  note: string | null;
  /** How to install the CLI when it is missing. */
  install: string | null;
  /** crew can run its sign-in / sign-out. */
  login: boolean;
  logout: boolean;
  /** Its sign-in opens in a terminal window. */
  terminal: boolean;
  /** One of the user's own providers. */
  user: boolean;
};

const TIMEOUT = 8000;

function run(cmd: string, args: string[], shell = false): { out: string; code: number } {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: TIMEOUT, shell, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** What a probe learns from a CLI that is installed. */
type Probe = Pick<ProviderAuth, 'signedIn' | 'account' | 'plan' | 'note'>;

const unknown = (out: string): Probe => ({ signedIn: null, account: null, plan: null, note: out.slice(0, 160) || 'no status from the CLI' });

/** Exit 0 means signed in; `pattern` pulls the account out of the output. */
function exitProbe(bin: string, args: string[], pattern: RegExp): Probe {
  const { out, code } = run(bin, args);
  const account = text(out.match(pattern)?.[1]);
  if (code === 0) return { signedIn: true, account, plan: null, note: null };
  return account ? { signedIn: false, account: null, plan: null, note: null } : unknown(out);
}

/** Each CLI's own status command. A CLI missing here is reported as installed, status unknown. */
const PROBES: Record<string, (bin: string) => Probe> = {
  claude: (bin) => {
    const { out } = run(bin, ['auth', 'status']);
    const json = jsonIn(out);
    if (!json) return unknown(out);
    const expires = text(json.loginExpiresAt);
    return {
      signedIn: json.loggedIn === true,
      account: text(json.email),
      plan: text(json.subscriptionType) ?? text(json.planTier),
      note: expires ? `expires ${expires.slice(0, 10)}` : null,
    };
  },
  agy: (bin) => exitProbe(bin, ['login', '--status'], /Signed in as\s+(.+?)\s*(?:\(|$)/i),
  // `codex login status` wording is not stable; the account is only taken from "Logged in as/with".
  codex: (bin) => exitProbe(bin, ['login', 'status'], /logged in (?:as|with)\s+(.+?)(?:\s|$)/i),
  ollama: () => ({ signedIn: null, account: null, plan: null, note: 'local models, no account' }),
  // The key lives in the user's environment; crew only checks it is there.
  openrouter: () =>
    process.env.OPENROUTER_API_KEY
      ? { signedIn: true, account: null, plan: null, note: 'key from OPENROUTER_API_KEY' }
      : { signedIn: false, account: null, plan: null, note: 'set OPENROUTER_API_KEY in your environment' },
  // --check exits 0 when a model is usable.
  openclaw: (bin) => ({ signedIn: run(bin, ['models', 'status', '--check']).code === 0, account: null, plan: null, note: null }),
  amp: (bin) => exitProbe(bin, ['account', 'list'], /([^\s@]+@[^\s]+)/),
};

export function authStatus(id: string): ProviderAuth {
  const provider = getProvider(id);
  const base: ProviderAuth = {
    id,
    label: provider?.label ?? id,
    installed: false,
    version: null,
    signedIn: null,
    account: null,
    plan: null,
    note: null,
    install: provider?.install ?? null,
    login: Boolean(provider?.login),
    logout: Boolean(provider?.logout),
    terminal: Boolean(provider?.loginInTerminal),
    user: Boolean(provider?.user),
  };
  if (!provider) return { ...base, note: 'unknown provider' };
  if (id === 'custom') return { ...base, installed: true, note: 'your own command, crew cannot check it' };
  const bin = which(provider.bin);
  if (!bin) return { ...base, note: 'not installed' };
  const installed = { ...base, installed: true, version: provider.user ? null : version(bin) };

  if (provider.user) {
    const status = userProviderSpecs().find((p) => p.id === id)?.status;
    if (!status) return { ...installed, note: 'no status command' };
    const { out, code } = run(status, [], true);
    return { ...installed, signedIn: code === 0, account: code === 0 ? text(out.split('\n')[0]) : null };
  }
  const probe = PROBES[id];
  return probe ? { ...installed, ...probe(bin) } : installed;
}

/** Runs a sign-in in its own terminal window, for CLIs that ask with menus or hidden input. */
export function openInTerminal(command: Command, cwd: string) {
  const line = [command.cmd, ...command.args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`)].join(' ');
  const script = `cd '${cwd.replace(/'/g, `'\\''`)}' && ${line}`;
  const detached = { detached: true, stdio: 'ignore' as const };
  if (process.platform === 'darwin') {
    const quoted = script.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    spawn('osascript', ['-e', `tell application "Terminal" to do script "${quoted}"`, '-e', 'tell application "Terminal" to activate'], detached).unref();
  } else if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', 'cmd', '/k', line], { ...detached, cwd }).unref();
  } else {
    // shortcut: x-terminal-emulator is Debian's alternative; other distros need it set.
    spawn('x-terminal-emulator', ['-e', 'sh', '-c', `${script}; printf 'Press Enter to close'; read _`], detached).unref();
  }
}

/** Every probe is a process, so the answers are cached for a minute. */
const CACHE_MS = 60_000;
let cache: { at: number; list: ProviderAuth[] } | null = null;

export function invalidateAuth() {
  cache = null;
}

/** Opens a link in the default browser. */
export function openUrl(url: string) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args as string[], { detached: true, stdio: 'ignore' }).unref();
}

/** Every provider crew knows about, installed ones first, with its own answer about being signed in. */
export function authStatuses(force = false): ProviderAuth[] {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.list;
  const list = allProviders()
    .filter((p) => p.id !== 'custom')
    .map((p) => authStatus(p.id))
    .sort((a, b) => Number(b.installed) - Number(a.installed));
  cache = { at: Date.now(), list };
  return list;
}

export function signOut(id: string): ProviderAuth {
  const command = getProvider(id)?.logout;
  if (command) run(command.cmd, command.args, command.shell);
  invalidateAuth();
  return authStatus(id);
}
