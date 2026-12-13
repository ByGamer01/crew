import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export type Invocation = {
  cmd: string;
  args: string[];
  stdin?: string;
  shell?: boolean;
};

export type Permission = 'edits' | 'full';

export type BuildContext = {
  model?: string;
  repo: string;
  command?: string;
  permission: Permission;
  /** Provider-side conversation to continue, so the agent keeps its context. */
  session?: string;
  /** How hard the agent should think; lower is cheaper. */
  effort?: string;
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
};

export type Provider = {
  id: string;
  label: string;
  bin: string;
  /** Providers without a stable non-interactive flag set are marked experimental. */
  experimental?: boolean;
  /**
   * The CLI can pick a conversation back up by id. For those we hand the
   * protocol rules once and let the session carry them, which is most of the
   * token bill in the other providers.
   */
  resumable?: boolean;
  /** Effort levels the CLI accepts, cheapest first. Empty when it has none. */
  efforts?: string[];
  build(prompt: string, ctx: BuildContext): Invocation;
  /** Reads the provider's machine-readable output. See `parseOutput`. */
  parse?(stdout: string): ParsedOutput;
};

export const PROVIDERS: Provider[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    resumable: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    // edits: the agent writes files without a prompt but cannot run commands,
    // so it verifies by reading. full: it can also run the tests.
    build: (prompt, { model, permission, session, effort }) => ({
      cmd: 'claude',
      args: [
        // --resume replays the conversation instead of paying for a fresh
        // cache write of the whole harness prompt on every turn.
        ...(session ? ['--resume', session] : []),
        '-p',
        prompt,
        ...(permission === 'full' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']),
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--effort', effort] : []),
        '--output-format',
        'json',
      ],
    }),
  },
  {
    id: 'agy',
    label: 'Antigravity (agy)',
    bin: 'agy',
    resumable: true,
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    build: (prompt, { model, permission, session, effort }) => ({
      cmd: 'agy',
      args: [
        '--print',
        prompt,
        ...(permission === 'full' ? ['--mode', 'auto', '--dangerously-skip-permissions'] : ['--mode', 'accept-edits']),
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
    experimental: true,
    build: (prompt, { model, permission }) => ({
      cmd: 'codex',
      args: [
        'exec',
        '--skip-git-repo-check',
        ...(permission === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
        ...(model ? ['--model', model] : []),
        prompt,
      ],
    }),
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    bin: 'ollama',
    build: (prompt, { model }) => ({
      cmd: 'ollama',
      args: ['run', model ?? 'qwen3:4b'],
      stdin: prompt,
    }),
  },
  {
    id: 'custom',
    label: 'Custom command',
    bin: '',
    // Escape hatch: `command` is a shell line where {prompt} is replaced by the
    // agent prompt. Keep it last so the built-ins stay the easy path.
    build: (prompt, { command }) => ({
      cmd: (command ?? 'echo "set command in crew.json"').replace(/\{prompt\}/g, quote(prompt)),
      args: [],
      shell: true,
    }),
  },
];

export function getProvider(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonEmpty = (value: unknown) => (typeof value === 'string' && value ? value : null);

/** The last JSON object in the output: some CLIs print warnings before it. */
function lastJsonObject(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim();
  if (!text) return null;
  const candidates = [text, ...text.split('\n').reverse()];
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
  const json = lastJsonObject(stdout);
  if (!json) return plain;
  const cost = isNumber(json.total_cost_usd) ? json.total_cost_usd : null;

  if (providerId === 'claude' && typeof json.result === 'string') {
    return { text: json.result, session: nonEmpty(json.session_id), usage: usageFrom(json.usage, cost) };
  }
  if (providerId === 'agy' && typeof json.response === 'string') {
    return { text: json.response, session: nonEmpty(json.conversation_id), usage: usageFrom(json.usage, cost) };
  }
  return plain;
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

export function version(bin: string): string | null {
  if (!bin) return null;
  try {
    const out = execFileSync(bin, ['--version'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().split('\n')[0].slice(0, 60);
  } catch {
    return null;
  }
}

export function describe(id: string): { id: string; label: string; ok: boolean; version: string | null } {
  const provider = getProvider(id);
  if (!provider) return { id, label: id, ok: false, version: null };
  if (provider.id === 'custom') return { id, label: provider.label, ok: true, version: null };
  const bin = which(provider.bin);
  return { id, label: provider.label, ok: Boolean(bin), version: bin ? version(bin) : null };
}

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
