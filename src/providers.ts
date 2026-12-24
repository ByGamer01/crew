import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Invocation = {
  cmd: string;
  args: string[];
  stdin?: string;
  shell?: boolean;
  /** Environment the provider itself needs, under the member's own `env`. */
  env?: Record<string, string>;
};

/** crew.json says `edits` or `full`; `read` is how every member is started while the run plans. */
export type Permission = 'read' | 'edits' | 'full';

/** A command crew runs for a provider: argv, or one shell line when `shell` is set. */
export type Command = { cmd: string; args: string[]; shell?: boolean };

export type BuildContext = {
  model?: string;
  repo: string;
  command?: string;
  permission: Permission;
  /** Provider-side conversation to continue, so the agent keeps its context. */
  session?: string;
  /** How hard the agent should think; lower is cheaper. */
  effort?: string;
  /** Keep the user's own MCP servers; off by default, they are most of a call's input. */
  mcp?: boolean;
  /** false: leave out the user's own settings (hooks, permissions); only the project's apply. */
  userSettings?: boolean;
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** null when the CLI does not price its own calls (agy, codex, ollama). */
  costUsd: number | null;
};

export type ParsedOutput = {
  text: string;
  session: string | null;
  usage: Usage | null;
  /** Why a call that exited cleanly still produced nothing, when the CLI says. */
  error?: string;
};

export type Provider = {
  id: string;
  label: string;
  bin: string;
  /** How to install the CLI, shown when it is missing. */
  install?: string;
  /** Signs the CLI in; crew never sees the credential. */
  login?: Command;
  /** The sign-in is an interactive prompt (a menu, a key): it needs a real terminal window. */
  loginInTerminal?: boolean;
  logout?: Command;
  /** Added by the user in ~/.crew/providers.json, not built in. */
  user?: boolean;
  /**
   * The CLI can pick a conversation back up by id. For those we hand the
   * protocol rules once and let the session carry them, which is most of the
   * token bill in the other providers.
   */
  resumable?: boolean;
  /**
   * With permission `read` the CLI itself refuses to change files, so planning is
   * a lock and not a request. The human is told about the members without it.
   * What the user's own settings always allow (a command, an MCP server) may still run.
   */
  readOnly?: boolean;
  /** Effort levels the CLI accepts, cheapest first. Empty when it has none. */
  efforts?: string[];
  build(prompt: string, ctx: BuildContext): Invocation;
};

export const PROVIDERS: Provider[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    install: 'npm i -g @anthropic-ai/claude-code',
    login: { cmd: 'claude', args: ['auth', 'login'] },
    logout: { cmd: 'claude', args: ['auth', 'logout'] },
    resumable: true,
    readOnly: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    // edits: the agent writes files without a prompt but cannot run commands,
    // so it verifies by reading. full: it can also run the tests. read: its plan
    // mode refuses edits; the settings refuse too what it would let a classifier
    // approve (shell commands) and take away the tool that ends the planning.
    build: (prompt, { model, permission, session, effort, mcp, userSettings }) => ({
      cmd: 'claude',
      args: [
        // --resume replays the conversation instead of paying for a fresh
        // cache write of the whole harness prompt on every turn.
        ...(session ? ['--resume', session] : []),
        '-p',
        prompt,
        // The user's own setup rides along, as in every other CLI: "mcp": false or the window's
        // switch leaves out their MCP servers, "userSettings": false their hooks and plugins.
        ...(mcp === false ? ['--strict-mcp-config'] : []),
        ...(userSettings === false ? ['--setting-sources', 'project,local'] : []),
        ...(permission === 'read'
          ? ['--permission-mode', 'plan', '--settings', '{"useAutoModeDuringPlan":false,"permissions":{"denyInsteadOfPrompting":true}}']
          : permission === 'full'
            ? ['--dangerously-skip-permissions']
            : ['--permission-mode', 'acceptEdits']),
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--effort', effort] : []),
        '--output-format',
        'json',
      ],
    }),
  },
  {
    id: 'agy',
    label: 'Antigravity',
    bin: 'agy',
    // --no-browser prints the URL and reads the code from stdin.
    login: { cmd: 'agy', args: ['login', '--no-browser'] },
    logout: { cmd: 'agy', args: ['logout'] },
    resumable: true,
    readOnly: true,
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    // read: its own plan mode only adds an instruction, and headless it approves
    // its own plan. A deny rule wins in every mode.
    // shortcut: undocumented whether these add to the user's own deny rules or
    // replace them for the call; send theirs along if they turn out to be lost.
    build: (prompt, { model, permission, session, effort }) => ({
      cmd: 'agy',
      args: [
        '--print',
        prompt,
        ...(permission === 'read'
          ? ['--settings', '{"agentMode":"","permissions":{"deny":["write_file(*)","command(*)","mcp(*)"]}}']
          : permission === 'full'
            ? ['--mode', 'auto', '--dangerously-skip-permissions']
            : ['--mode', 'accept-edits']),
        ...(model ? ['--model', model] : []),
        ...(session ? ['--conversation', session] : []),
        ...(effort ? ['--effort', effort] : []),
        '--output-format',
        'json',
      ],
    }),
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    bin: 'codex',
    install: 'npm i -g @openai/codex',
    login: { cmd: 'codex', args: ['login'] },
    logout: { cmd: 'codex', args: ['logout'] },
    readOnly: true,
    build: (prompt, { model, permission }) => ({
      cmd: 'codex',
      args: [
        'exec',
        '--skip-git-repo-check',
        // edits needs the workspace sandbox. read never asks: a reviewer in the user's config could approve a way out.
        ...(permission === 'read'
          ? ['--sandbox', 'read-only', '-c', 'approval_policy=never']
          : permission === 'full'
            ? ['--dangerously-bypass-approvals-and-sandbox']
            : ['--sandbox', 'workspace-write']),
        ...(model ? ['--model', model] : []),
        prompt,
      ],
    }),
  },
  {
    id: 'ollama',
    label: 'Ollama',
    bin: 'ollama',
    install: 'https://ollama.com/download',
    // It has no tools: whatever the permission, it only prints text.
    readOnly: true,
    build: (prompt, { model }) => ({
      cmd: 'ollama',
      args: ['run', model ?? 'qwen3:4b'],
      stdin: prompt,
    }),
  },
  {
    // Not a CLI: Claude Code pointed at OpenRouter, as OpenRouter documents it.
    // The key stays in the user's environment; crew never stores it.
    id: 'openrouter',
    label: 'OpenRouter',
    bin: 'claude',
    install: 'needs Claude Code and OPENROUTER_API_KEY in your environment',
    resumable: true,
    readOnly: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    build: (prompt, ctx) => ({
      ...PROVIDERS[0].build(prompt, ctx),
      env: {
        ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
        ANTHROPIC_AUTH_TOKEN: process.env.OPENROUTER_API_KEY ?? '',
        ANTHROPIC_API_KEY: '',
      },
    }),
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bin: 'opencode',
    install: 'curl -fsSL https://opencode.ai/v2/install | bash',
    login: { cmd: 'opencode', args: ['auth', 'login'] },
    loginInTerminal: true,
    // shortcut: --auto approves edits and commands alike; no edits-only switch is documented.
    // read: its plan agent refuses edits but still runs shell commands, so it is not `readOnly`.
    build: (prompt, { model, permission }) => ({
      cmd: 'opencode',
      args: [
        'run',
        prompt,
        ...(permission === 'read' ? ['--agent', 'plan'] : permission === 'full' ? ['--auto'] : []),
        ...(model ? ['--model', model] : []),
      ],
    }),
  },
  {
    id: 'hermes',
    label: 'Hermes Agent',
    bin: 'hermes',
    install: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    login: { cmd: 'hermes', args: ['auth'] },
    loginInTerminal: true,
    // -z prints only the final reply.
    build: (prompt, { model, permission }) => ({
      cmd: 'hermes',
      args: ['-z', prompt, ...(permission === 'full' ? ['--yolo'] : []), ...(model ? ['-m', model] : [])],
    }),
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    bin: 'openclaw',
    install: 'npm install -g openclaw@latest',
    login: { cmd: 'openclaw', args: ['onboard'] },
    loginInTerminal: true,
    efforts: ['off', 'minimal', 'low', 'medium', 'high'],
    build: (prompt, { model, effort }) => ({
      cmd: 'openclaw',
      args: ['agent', '--message', prompt, '--json', ...(model ? ['--model', model] : []), ...(effort ? ['--thinking', effort] : [])],
    }),
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    bin: 'gemini',
    install: 'npm install -g @google/gemini-cli',
    // Sign-in is a menu inside the CLI ("Sign in with Google").
    login: { cmd: 'gemini', args: [] },
    loginInTerminal: true,
    readOnly: true,
    // read: never `--approval-mode plan`, which headless ends in YOLO; see gemini-plan.toml.
    build: (prompt, { model, permission }) => ({
      cmd: 'gemini',
      args: [
        '-p',
        prompt,
        '--approval-mode',
        ...(permission === 'read'
          ? ['default', '--admin-policy', fileURLToPath(new URL('./gemini-plan.toml', import.meta.url))]
          : [permission === 'full' ? 'yolo' : 'auto_edit']),
        ...(model ? ['-m', model] : []),
        '-o',
        'json',
      ],
    }),
  },
  {
    id: 'mistral',
    label: 'Mistral Vibe',
    bin: 'vibe',
    install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash',
    // Sign-in is an API key prompt, or the browser for Le Chat accounts.
    login: { cmd: 'vibe', args: ['--setup'] },
    loginInTerminal: true,
    logout: { cmd: 'vibe', args: ['logout'] },
    resumable: true,
    readOnly: true,
    efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    build: (prompt, { model, permission, session, effort }) => ({
      cmd: 'vibe',
      args: [
        ...(session ? ['--resume', session] : []),
        '-p',
        prompt,
        // --trust: headless Vibe refuses a folder it was never asked about, and crew already chose it.
        '--trust',
        '--approval-policy',
        // ask: with nobody to answer, whatever needs approval is denied.
        permission === 'read' ? 'ask' : permission === 'full' ? 'auto-approve' : 'accept-edits',
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--thinking', effort] : []),
        '--output',
        'json',
      ],
    }),
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    bin: 'qwen',
    install: 'npm install -g @qwen-code/qwen-code@latest',
    // Sign-in is /auth inside the CLI.
    login: { cmd: 'qwen', args: [] },
    loginInTerminal: true,
    resumable: true,
    readOnly: true,
    build: (prompt, { model, permission, session }) => ({
      cmd: 'qwen',
      args: [
        ...(session ? ['--resume', session] : []),
        '-p',
        prompt,
        '--approval-mode',
        permission === 'read' ? 'plan' : permission === 'full' ? 'yolo' : 'auto-edit',
        ...(model ? ['-m', model] : []),
        '-o',
        'json',
      ],
    }),
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    bin: 'kimi',
    install: 'npm install -g @moonshot-ai/kimi-code',
    login: { cmd: 'kimi', args: ['login'] },
    loginInTerminal: true,
    // -p already approves edits and commands, and refuses --plan.
    build: (prompt, { model }) => ({ cmd: 'kimi', args: ['-p', prompt, ...(model ? ['-m', model] : [])] }),
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    bin: 'copilot',
    install: 'npm install -g @github/copilot',
    login: { cmd: 'copilot', args: ['login'] },
    loginInTerminal: true,
    readOnly: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    build: (prompt, { model, permission, effort }) => ({
      cmd: 'copilot',
      args: [
        '-p',
        prompt,
        '-s',
        '--no-ask-user',
        ...(permission === 'full' ? ['--allow-all'] : ['--allow-all-paths']),
        // Its plan mode lets through what it cannot classify; a denied tool stays denied.
        ...(permission === 'read' ? ['--deny-tool=write,shell'] : []),
        ...(model ? [`--model=${model}`] : []),
        ...(effort ? [`--effort=${effort}`] : []),
      ],
    }),
  },
  {
    id: 'grok',
    label: 'Grok Build (Cursor)',
    bin: 'grok',
    install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
    login: { cmd: 'grok', args: ['login'] },
    loginInTerminal: true,
    // Its sandbox is Seatbelt or Landlock: Windows has neither.
    readOnly: process.platform !== 'win32',
    // shortcut: --always-approve covers commands too; no edits-only switch is documented.
    build: (prompt, { model, permission }) => ({
      cmd: 'grok',
      args: ['-p', prompt, '--always-approve', ...(permission === 'read' ? ['--sandbox', 'read-only'] : []), ...(model ? ['-m', model] : [])],
    }),
  },
  {
    id: 'crush',
    label: 'Crush',
    bin: 'crush',
    install: 'npm install -g @charmland/crush',
    login: { cmd: 'crush', args: ['login'] },
    loginInTerminal: true,
    efforts: ['low', 'medium', 'high'],
    // -y still blocks dangerous commands; -yy allows everything.
    build: (prompt, { model, permission, effort }) => ({
      cmd: 'crush',
      args: ['run', prompt, permission === 'full' ? '-yy' : '-y', ...(model ? ['-m', model] : []), ...(effort ? ['--reasoning-effort', effort] : [])],
    }),
  },
  {
    id: 'goose',
    label: 'Goose',
    bin: 'goose',
    install: 'brew install block-goose-cli',
    login: { cmd: 'goose', args: ['configure'] },
    loginInTerminal: true,
    // shortcut: GOOSE_MODE=auto approves edits and commands alike.
    build: (prompt, { model }) => ({
      cmd: 'goose',
      args: ['run', '-q', '-t', prompt, ...(model ? ['--model', model] : [])],
      env: { GOOSE_MODE: 'auto' },
    }),
  },
  {
    id: 'amp',
    label: 'Amp',
    bin: 'amp',
    install: 'curl -fsSL https://ampcode.com/install.sh | bash',
    login: { cmd: 'amp', args: ['login'] },
    loginInTerminal: true,
    logout: { cmd: 'amp', args: ['logout'] },
    // shortcut: approvals follow the amp.dangerouslyAllowAll setting; crew passes no flag.
    build: (prompt) => ({ cmd: 'amp', args: ['-x', prompt] }),
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    bin: 'droid',
    install: 'curl -fsSL https://app.factory.ai/cli | sh',
    // Sign-in is /login inside the CLI.
    login: { cmd: 'droid', args: [] },
    loginInTerminal: true,
    resumable: true,
    readOnly: true,
    efforts: ['off', 'low', 'medium', 'high'],
    // Without --auto it only reads; low edits files; high also runs any command.
    build: (prompt, { model, permission, session, effort }) => ({
      cmd: 'droid',
      args: [
        'exec',
        prompt,
        ...(permission === 'read' ? [] : ['--auto', permission === 'full' ? 'high' : 'low']),
        ...(session ? ['-s', session] : []),
        ...(model ? ['-m', model] : []),
        ...(effort ? ['-r', effort] : []),
        '-o',
        'json',
      ],
    }),
  },
  {
    id: 'custom',
    label: 'Custom command',
    bin: '',
    // Escape hatch: `command` is a shell line where {prompt} is replaced by the
    // agent prompt. Keep it last so the built-ins stay the easy path.
    build: (prompt, { command }) => ({
      // A function, not a string: a string replacement reads $$, $& and $' in the prompt as patterns.
      cmd: (command ?? 'echo "set command in crew.json"').replace(/\{prompt\}/g, () => quote(prompt)),
      args: [],
      shell: true,
    }),
  },
];

export function getProvider(id: string): Provider | undefined {
  return allProviders().find((p) => p.id === id);
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonEmpty = (value: unknown) => (typeof value === 'string' && value ? value : null);

/** The last JSON object in the output: some CLIs print warnings before it. */
function lastJsonObject(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim();
  if (!text) return null;
  // Whole output, pretty-printed JSON after a log line, then single lines from the end.
  const block = text.indexOf('\n{');
  const candidates = [text, ...(block === -1 ? [] : [text.slice(block + 1)]), ...text.split('\n').reverse()];
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object') return value as Record<string, unknown>;
    } catch {
      /* not this one */
    }
  }
  return null;
}

function usageFrom(raw: unknown, costUsd: number | null = null): Usage | null {
  if (!raw || typeof raw !== 'object') return costUsd === null ? null : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd };
  const u = raw as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const key of keys) if (isNumber(u[key])) return u[key] as number;
    return 0;
  };
  return {
    input: pick('input_tokens', 'inputTokens'),
    output: pick('output_tokens', 'outputTokens'),
    cacheRead: pick('cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens'),
    cacheWrite: pick('cache_creation_input_tokens', 'cache_write_tokens'),
    costUsd,
  };
}

/**
 * Turns a provider's machine-readable stdout into the reply text, the session
 * id to continue next turn and what the call cost. Unknown shapes fall back to
 * the raw text, so a CLI that ignores `--output-format` still works.
 */
export function parseOutput(providerId: string, stdout: string): ParsedOutput {
  const plain: ParsedOutput = { text: stdout, session: null, usage: null };
  if (providerId === 'qwen') return qwenOutput(stdout) ?? plain;
  if (providerId === 'mistral') return vibeOutput(stdout) ?? plain;
  const json = lastJsonObject(stdout);
  if (!json) return plain;
  const cost = isNumber(json.total_cost_usd) ? json.total_cost_usd : null;

  // An error result (max turns, a failed run) has no `result` but was still billed and has a session.
  if ((providerId === 'claude' || providerId === 'openrouter') && (typeof json.result === 'string' || json.type === 'result')) {
    const text = typeof json.result === 'string' ? json.result : '';
    const error = json.is_error === true ? `ended with ${String(json.subtype ?? 'an error')}${text ? `: ${text.slice(0, 200)}` : ''}` : undefined;
    return { text, session: nonEmpty(json.session_id), usage: usageFrom(json.usage, cost), error };
  }
  if (providerId === 'agy' && typeof json.response === 'string') {
    // Headless agy cannot ask for a permission, so a blocked tool ends the turn with nothing said.
    const denied = Array.isArray(json.denied_actions)
      ? (json.denied_actions as { display_name?: unknown }[]).map((d) => String(d.display_name ?? 'a tool'))
      : [];
    const error = !json.response.trim() && denied.length ? `needed ${denied.join(', ')}, which this seat may not use (permission "edits", or the run is planning)` : undefined;
    return { text: json.response, session: nonEmpty(json.conversation_id), usage: usageFrom(json.usage, cost), error };
  }
  if (providerId === 'gemini' && typeof json.response === 'string') {
    return { text: json.response, session: null, usage: null };
  }
  if (providerId === 'droid' && typeof json.result === 'string') {
    return { text: json.result, session: nonEmpty(json.session_id), usage: usageFrom(json.usage, cost) };
  }
  if (providerId === 'openclaw' && Array.isArray(json.payloads)) {
    const text = (json.payloads as { text?: unknown }[]).map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n');
    return { text, session: null, usage: null };
  }
  return plain;
}

/** Vibe prints its session as a JSON array of entries; the reply is the last assistant message. */
function vibeOutput(stdout: string): ParsedOutput | null {
  try {
    const entries = JSON.parse(stdout.trim()) as Record<string, unknown>[];
    if (!Array.isArray(entries)) return null;
    const reply = [...entries].reverse().find((e) => e?.type === 'message' && e.role === 'assistant');
    const content = Array.isArray(reply?.content) ? (reply.content as { type?: unknown; text?: unknown }[]) : [];
    const text = content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
    return { text, session: nonEmpty(entries.find((e) => e?.sessionId)?.sessionId), usage: null };
  } catch {
    return null;
  }
}

/** Qwen prints a JSON array of records; the last `result` record holds the reply and session. */
function qwenOutput(stdout: string): ParsedOutput | null {
  try {
    const records = JSON.parse(stdout.trim()) as Record<string, unknown>[];
    const result = Array.isArray(records) ? [...records].reverse().find((r) => r?.type === 'result') : undefined;
    if (!result || typeof result.result !== 'string') return null;
    return { text: result.result, session: nonEmpty(result.session_id), usage: usageFrom(result.usage) };
  } catch {
    return null;
  }
}

/** `$0.72 · 83.0k in (83.0k cached) / 43 out` — the same shape in CLI and report. */
export function describeUsage(usage: Usage | null): string {
  if (!usage) return 'no usage reported';
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const tokens = `${k(usage.input + usage.cacheRead + usage.cacheWrite)} in${
    usage.cacheRead ? ` (${k(usage.cacheRead)} cached)` : ''
  } / ${k(usage.output)} out`;
  return usage.costUsd === null ? tokens : `$${usage.costUsd.toFixed(2)} · ${tokens}`;
}

export function which(bin: string): string | null {
  if (!bin) return null;
  if (bin.includes('/')) {
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, bin);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** Whether the provider's CLI can run here. */
export function installed(id: string): boolean {
  const provider = getProvider(id);
  return provider?.id === 'custom' || Boolean(provider && which(provider.bin));
}

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** What the user writes in ~/.crew/providers.json for an agent crew does not ship. */
export type UserProviderSpec = {
  id: string;
  label?: string;
  /** Shell line; {prompt} becomes the prompt, or the prompt goes on stdin when absent. */
  run: string;
  login?: string;
  logout?: string;
  /** Shell line that exits 0 when signed in; its first output line is the account. */
  status?: string;
};

export function userProvidersPath() {
  return join(process.env.CREW_HOME ?? join(homedir(), '.crew'), 'providers.json');
}

export function userProviderSpecs(): UserProviderSpec[] {
  const path = userProvidersPath();
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { providers?: unknown };
    return Array.isArray(raw.providers) ? (raw.providers as UserProviderSpec[]).filter((p) => p && typeof p.run === 'string') : [];
  } catch {
    return [];
  }
}

const shellLine = (line: string | undefined): Command | undefined => (line?.trim() ? { cmd: line.trim(), args: [], shell: true } : undefined);

function fromSpec(spec: UserProviderSpec): Provider {
  return {
    id: spec.id,
    label: spec.label?.trim() || spec.id,
    // The first word of the run line is the binary, so "installed" means something.
    bin: spec.run.trim().split(/\s+/)[0] ?? '',
    user: true,
    login: shellLine(spec.login),
    // A user's sign-in may ask anything; a terminal window can answer it.
    loginInTerminal: true,
    logout: shellLine(spec.logout),
    build: (prompt) =>
      spec.run.includes('{prompt}')
        ? { cmd: spec.run.replace(/\{prompt\}/g, () => quote(prompt)), args: [], shell: true }
        : { cmd: spec.run, args: [], shell: true, stdin: prompt },
  };
}

/** Built-in providers first, then the user's own. */
export function allProviders(): Provider[] {
  return [...PROVIDERS, ...userProviderSpecs().map(fromSpec)];
}

/** Adds or replaces one of the user's providers. Throws on a bad spec. */
export function saveUserProvider(spec: UserProviderSpec) {
  const id = spec.id?.trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(id ?? '')) throw new Error('the id may only use a-z 0-9 _ -');
  if (PROVIDERS.some((p) => p.id === id)) throw new Error(`"${id}" is a built-in provider`);
  if (!spec.run?.trim()) throw new Error('the run command is required');
  const clean: UserProviderSpec = { id, run: spec.run.trim() };
  for (const key of ['label', 'login', 'logout', 'status'] as const) {
    const value = spec[key]?.trim();
    if (value) clean[key] = value;
  }
  writeUserProviders([...userProviderSpecs().filter((p) => p.id !== id), clean]);
}

export function removeUserProvider(id: string) {
  writeUserProviders(userProviderSpecs().filter((p) => p.id !== id));
}

function writeUserProviders(providers: UserProviderSpec[]) {
  const path = userProvidersPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ providers }, null, 2) + '\n');
}
