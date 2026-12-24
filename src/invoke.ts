import { execFileSync, spawn } from 'node:child_process';
import { getProvider, parseOutput, which, type Usage } from './providers.ts';
import type { MemberConfig } from './config.ts';
import type { RunMode } from './db.ts';

/**
 * One call to one member: resolve the provider, build the invocation and run
 * the CLI process to completion. The agent is an ordinary child process with
 * no way to call back; its only channel is the protocol block in its output.
 */

export type Call = {
  text: string;
  /** The provider-side conversation to continue on this member's next turn. */
  session: string | null;
  usage: Usage | null;
  error: string | null;
  exitCode: number | null;
  /** True when the run's stop signal killed the call: not a failure, and no turn is recorded for it. */
  aborted?: boolean;
};

export function invoke(args: {
  repo: string;
  member: MemberConfig;
  prompt: string;
  timeoutSeconds: number;
  session?: string | null;
  /** While the run plans every member is started read-only, a `full` one too. */
  mode?: RunMode;
  /** Aborting kills the call and its whole process tree; an already-aborted signal never spawns. */
  signal?: AbortSignal;
}): Promise<Call> {
  // A stop that arrived before this call means the call never happens.
  if (args.signal?.aborted) {
    return Promise.resolve({ text: '', session: null, usage: null, error: null, exitCode: null, aborted: true });
  }
  const provider = getProvider(args.member.provider);
  if (!provider) {
    return Promise.resolve({ text: '', session: null, usage: null, error: `unknown provider "${args.member.provider}"`, exitCode: null });
  }
  if (provider.id !== 'custom' && !which(provider.bin)) {
    return Promise.resolve({ text: '', session: null, usage: null, error: `${provider.bin} is not installed`, exitCode: null });
  }

  const inv = provider.build(args.prompt, {
    model: args.member.model,
    repo: args.repo,
    command: args.member.command,
    permission: args.mode === 'plan' ? 'read' : (args.member.permission ?? 'edits'),
    session: args.session ?? undefined,
    effort: args.member.effort,
    mcp: args.member.mcp,
    userSettings: args.member.userSettings,
  });

  return new Promise((resolve) => {
    const child = spawn(inv.cmd, inv.args, {
      cwd: args.repo,
      shell: inv.shell ?? false,
      env: {
        ...process.env,
        CREW_MEMBER: args.member.name,
        CREW_PROVIDER: args.member.provider,
        ...(inv.env ?? {}),
        // A member may point its CLI at a local model; the member wins.
        ...(args.member.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    let settled = false;
    const finish = (result: Call) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      args.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    // Some CLI versions print their JSON result on stderr; read it there when stdout is empty.
    const parsed = () => parseOutput(provider.id, out.trim() ? out : err);

    const timer = setTimeout(() => {
      if (running(child)) killTree(child.pid as number);
      finish({ ...parsed(), text: out, error: `timed out after ${args.timeoutSeconds}s`, exitCode: null });
    }, args.timeoutSeconds * 1000);

    // The stop signal kills the whole tree, so no agent keeps editing the repo after the stop.
    const onAbort = () => {
      if (running(child)) killTree(child.pid as number);
      finish({ ...parsed(), text: out, error: null, exitCode: null, aborted: true });
    };
    args.signal?.addEventListener('abort', onAbort, { once: true });
    // The signal may have fired between the first check and this listener.
    if (args.signal?.aborted) onAbort();

    // Decode the stream, not each chunk: a chunk can split a UTF-8 character.
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
    child.on('error', (e) => finish({ text: out, session: null, usage: null, error: e.message, exitCode: null }));
    child.on('close', (code) => {
      const result = parsed();
      finish({
        ...result,
        error:
          code !== 0
            ? (err.trim() || result.text.trim()).slice(-600) || `exited with code ${code}`
            : (result.error ?? (result.text.trim() ? null : 'replied with nothing')),
        exitCode: code,
      });
    });

    if (inv.stdin) child.stdin.end(inv.stdin);
    else child.stdin.end();
  });
}

/**
 * Stops a process and everything it started. Killing only the child left a
 * shell's own children (a custom command, a CLI's tools) editing the repo
 * into the next round.
 */
/** Only while the child itself runs: once it has exited its pid may belong to another process. */
function running(child: { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null }) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

export function killTree(pid: number) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
    return;
  }
  // Listed once, before anything dies: an orphan's parent becomes init and the tree is lost.
  const children = new Map<number, number[]>();
  try {
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (child) children.set(parent, [...(children.get(parent) ?? []), child]);
    }
  } catch {
    /* no ps: the child alone */
  }
  const tree: number[] = [];
  const walk = (p: number) => {
    tree.push(p);
    for (const c of children.get(p) ?? []) walk(c);
  };
  walk(pid);
  const signal = (sig: NodeJS.Signals) => {
    for (const p of tree) {
      try {
        process.kill(p, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal('SIGTERM');
  setTimeout(() => signal('SIGKILL'), 5000).unref();
}

/** Runs a shell command; resolves with its output and whether it passed. A timeout or the stop signal kills its whole tree. */
export function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; output: string; aborted?: boolean }> {
  // A stop that arrived first means the command never runs.
  if (signal?.aborted) return Promise.resolve({ ok: false, output: '', aborted: true });
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let settled = false;
    const keep = (d: string) => {
      output = (output + d).slice(-64 * 1024);
    };
    const finish = (result: { ok: boolean; output: string; aborted?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    const timer = setTimeout(() => {
      if (running(child)) killTree(child.pid as number);
      keep(`\ntimed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    const onAbort = () => {
      if (running(child)) killTree(child.pid as number);
      finish({ ok: false, output, aborted: true });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // The signal may have fired between the first check and this listener.
    if (signal?.aborted) onAbort();
    child.on('error', (e) => finish({ ok: false, output: e.message }));
    child.on('close', (code) => finish({ ok: code === 0, output }));
  });
}
