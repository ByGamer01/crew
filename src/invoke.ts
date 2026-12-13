import { spawn } from 'node:child_process';
import { getProvider, parseOutput, which, type Usage } from './providers.ts';
import type { MemberConfig } from './config.ts';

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
};

export function invoke(args: {
  repo: string;
  member: MemberConfig;
  prompt: string;
  timeoutSeconds: number;
  session?: string | null;
}): Promise<Call> {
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
    permission: args.member.permission ?? 'edits',
    session: args.session ?? undefined,
    effort: args.member.effort,
  });

  return new Promise((resolve) => {
    const child = spawn(inv.cmd, inv.args, {
      cwd: args.repo,
      shell: inv.shell ?? false,
      env: {
        ...process.env,
        CREW_MEMBER: args.member.name,
        CREW_PROVIDER: args.member.provider,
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
      resolve(result);
    };

    const parsed = () => parseOutput(provider.id, out);

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000);
      finish({ ...parsed(), text: out, error: `timed out after ${args.timeoutSeconds}s`, exitCode: null });
    }, args.timeoutSeconds * 1000);

    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (err += String(d)));
    child.on('error', (e) => finish({ text: out, session: null, usage: null, error: e.message, exitCode: null }));
    child.on('close', (code) => {
      const result = parsed();
      finish({
        ...result,
        // A failed call often prints a JSON error object instead of a reply:
        // keep the raw output when parsing produced nothing readable.
        text: result.text === out ? out : result.text,
        error: code === 0 ? null : err.trim().slice(-600) || `exited with code ${code}`,
        exitCode: code,
      });
    });

    if (inv.stdin) child.stdin.end(inv.stdin);
    else child.stdin.end();
  });
}
