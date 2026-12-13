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
};

export type Provider = {
  id: string;
  label: string;
  bin: string;
  /** Providers without a stable non-interactive flag set are marked experimental. */
  experimental?: boolean;
  build(prompt: string, ctx: BuildContext): Invocation;
};

export const PROVIDERS: Provider[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    // edits: the agent writes files without a prompt but cannot run commands,
    // so it verifies by reading. full: it can also run the tests.
    build: (prompt, { model, permission }) => ({
      cmd: 'claude',
      args: [
        '-p',
        prompt,
        ...(permission === 'full' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']),
        ...(model ? ['--model', model] : []),
      ],
    }),
  },
  {
    id: 'agy',
    label: 'Antigravity (agy)',
    bin: 'agy',
    build: (prompt, { model, permission }) => ({
      cmd: 'agy',
      args: [
        '--print',
        prompt,
        ...(permission === 'full' ? ['--mode', 'auto', '--dangerously-skip-permissions'] : ['--mode', 'accept-edits']),
        ...(model ? ['--model', model] : []),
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
      cmd: (command ?? 'echo "set command in buzon.json"').replace(/\{prompt\}/g, quote(prompt)),
      args: [],
      shell: true,
    }),
  },
];

export function getProvider(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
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
