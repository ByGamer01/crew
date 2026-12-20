import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Store, type Flow, type RunMode } from './db.ts';
import { addMember, loadConfig, setPermission, setPersonal, resolveFlow, runConfig, type Config } from './config.ts';
import { runTeam } from './run.ts';
import { replyProse } from './protocol.ts';
import { authStatuses, invalidateAuth, openInTerminal, openUrl, signOut } from './auth.ts';
import { allProviders, getProvider, removeUserProvider, saveUserProvider, which, type UserProviderSpec } from './providers.ts';
import { dim, ok, step, warn } from './ui.ts';

export type UiOptions = {
  repo: string;
  port: number;
};

/** The run this server started; one at a time. The controller is what /api/stop aborts. */
type ActiveRun = { goal: string; startedAt: string; controller: AbortController };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

type Diff = { stat: string; untracked: string; patch: string; truncated: boolean } | null;
const git = promisify(execFile);

/**
 * The working-tree diff the window shows; null outside a git repo. Async and
 * shared between polls: on a large repo the three commands take a second, and
 * the window asks every second on the thread that also runs the chat.
 */
let diffCache: { repo: string; at: number; value: Promise<Diff> } | null = null;
function repoDiff(repo: string): Promise<Diff> {
  if (diffCache?.repo === repo && Date.now() - diffCache.at < 2000) return diffCache.value;
  diffCache = { repo, at: Date.now(), value: readDiff(repo) };
  return diffCache.value;
}

async function readDiff(repo: string): Promise<Diff> {
  const opts = { cwd: repo, encoding: 'utf8' as const, timeout: 8000, maxBuffer: 16_000_000 };
  try {
    const [stat, patch, others] = await Promise.all([
      git('git', ['diff', 'HEAD', '--stat'], opts).then((r) => r.stdout.trim()),
      git('git', ['diff', 'HEAD'], opts).then((r) => r.stdout),
      git('git', ['ls-files', '--others', '--exclude-standard'], opts).then((r) => r.stdout),
    ]);
    const untracked = others
      .split('\n')
      .filter((line) => line && !line.startsWith('.crew/'))
      .join('\n')
      .trim();
    const limit = 200_000;
    return {
      stat,
      untracked,
      patch: patch.slice(0, limit),
      truncated: patch.length > limit,
    };
  } catch {
    return null;
  }
}

/** Runs from before the reply column: the answer is still in the turn's transcript, so read it from there. */
export function savedReply(repo: string, runId: string, member: string, n: number): string | null {
  try {
    const file = readFileSync(join(repo, '.crew', 'runs', runId, 'turns', `${member}-${String(n).padStart(2, '0')}.md`), 'utf8');
    const start = file.indexOf('## reply\n\n~~~text\n');
    const end = file.lastIndexOf('\n~~~');
    if (start < 0 || end <= start) return null;
    const text = file.slice(start + '## reply\n\n~~~text\n'.length, end);
    return text === '(empty)' ? null : replyProse(text) || null;
  } catch {
    return null;
  }
}

function branch(repo: string) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}


function dbPath(repo: string) {
  return join(repo, '.crew', 'crew.db');
}

/** A provider CLI signing in: it prints a URL and waits for the code on stdin. */
type Login = {
  provider: string;
  output: string;
  status: 'running' | 'done' | 'failed';
  code: number | null;
  child: ChildProcess;
};

const OPEN_LOGIN_OUTPUT = 8000;

function loginState(login: Login | undefined) {
  if (!login) return { provider: null, status: 'none', output: '', code: null };
  return {
    provider: login.provider,
    status: login.status,
    output: login.output.slice(-OPEN_LOGIN_OUTPUT),
    code: login.code,
  };
}

function statePayload(repo: string, wantedRun: string | null, active: ActiveRun | null, login: Login | undefined, diff: Diff) {
  let config: Config | null = null;
  let configError: string | null = null;
  try {
    config = loadConfig(repo);
  } catch (error) {
    // No crew.json yet is a fresh project, not a fault; a broken one would otherwise look like an empty crew.
    if (existsSync(join(repo, 'crew.json'))) configError = `crew.json: ${error instanceof Error ? error.message : String(error)}`.replace(/\s+/g, ' '); // JSON errors quote the file, newlines included
  }
  const base = {
    repo,
    branch: branch(repo),
    config,
    configError,
    // The effort levels each provider's CLI accepts, for the window's crew picker.
    efforts: Object.fromEntries(allProviders().map((p) => [p.id, p.efforts ?? []])),
    login: loginState(login),
    // The window reads `active` as "a run is going"; `stopping` says the stop was asked and it is winding down.
    active: active ? { goal: active.goal, startedAt: active.startedAt, stopping: active.controller.signal.aborted } : null,
    runs: [] as unknown[],
    run: null as unknown,
    diff: null as unknown,
  };
  if (!existsSync(dbPath(repo))) return base;

  const store = new Store(dbPath(repo));
  try {
    const runs = store.listRuns();
    const runId = wantedRun ?? runs[0]?.id;
    const run = runId ? store.getRun(runId) : undefined;
    if (!run) return { ...base, runs };
    return {
      ...base,
      runs,
      run: {
        id: run.id,
        goal: run.goal,
        status: run.status,
        mode: run.mode,
        flow: run.flow,
        lead: run.lead,
        check_passed: run.check_passed,
        started_at: run.started_at,
        ended_at: run.ended_at,
        // The window shows the time in the user's zone; the server runs on their machine.
        ended_local: run.ended_at ? new Date(run.ended_at).toTimeString().slice(0, 5) : null,
        members: store.listMembers(run.id),
        tasks: store.listTasks(run.id),
        messages: store.messages(run.id, -1),
        turns: store.turns(run.id).map((t) => (t.reply == null && !t.error ? { ...t, reply: savedReply(repo, run.id, t.member, t.n) } : t)),
        worktrees: store.listWorktrees(run.id).map((w) => ({ member: w.member, branch: w.branch })),
        spend: store.spend(run.id),
      },
      diff,
    };
  } finally {
    store.close();
  }
}

export type UiHandle = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

/** Builds the window's API server without printing anything, so tests can drive it. */
export async function createUiServer(options: UiOptions): Promise<UiHandle> {
  const { repo } = options;
  let active: ActiveRun | null = null;
  let lastError: string | null = null;
  const logins = new Map<string, Login>();
  let lastLogin: Login | undefined;

  /** One run at a time: a new one, or a finished thread taken up again. `run` receives the signal /api/stop aborts. */
  const start = (goal: string, run: (signal: AbortSignal) => ReturnType<typeof runTeam>) => {
    const controller = new AbortController();
    active = { goal, startedAt: new Date().toISOString(), controller };
    lastError = null;
    step('app', dim(`run started: ${goal}`));
    run(controller.signal)
      .then((result) => ok(`run ${result.runId} ${result.stopped ? 'stopped on request' : 'finished'}`))
      .catch((error: unknown) => {
        lastError = error instanceof Error ? error.message : String(error);
        warn(`run failed: ${lastError}`);
      })
      .finally(() => {
        active = null;
      });
  };

  const server = createServer(async (req, res) => {
    // Only the window may call. A web page's fetch sends an Origin; an <img> or a
    // link sends none, but every current browser marks it with Sec-Fetch-Site;
    // DNS rebinding shows up as a foreign Host. The window sends none of these.
    const site = req.headers['sec-fetch-site'];
    if (req.headers.origin || (site && site !== 'none') || !/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://localhost:${options.port}`);

    try {
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const diff = await repoDiff(repo);
        json(res, 200, { ...statePayload(repo, url.searchParams.get('run'), active, lastLogin, diff), error: lastError });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers') {
        json(res, 200, { providers: await authStatuses(url.searchParams.get('refresh') === '1') });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/providers') {
        try {
          saveUserProvider(JSON.parse((await readBody(req)) || '{}') as UserProviderSpec);
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'bad provider' });
          return;
        }
        invalidateAuth();
        json(res, 200, { providers: await authStatuses(true) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/providers/remove') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { id?: string };
        removeUserProvider(payload.id ?? '');
        invalidateAuth();
        json(res, 200, { providers: await authStatuses(true) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/members') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string };
        if (!getProvider(payload.provider ?? '') || payload.provider === 'custom') {
          json(res, 400, { error: `unknown provider "${payload.provider}"` });
          return;
        }
        try {
          json(res, 200, { name: addMember(repo, payload.provider!) });
        } catch (error) {
          // A crew.json that does not parse is left as it is: the human fixes it, crew never rewrites it.
          json(res, 409, { error: `crew.json: ${error instanceof Error ? error.message : String(error)}`.replace(/\s+/g, ' ') });
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/permission') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { members?: unknown; permission?: unknown };
        if (!Array.isArray(payload.members) || (payload.permission !== 'edits' && payload.permission !== 'full')) {
          json(res, 400, { error: 'permission needs members and "edits" or "full"' });
          return;
        }
        setPermission(repo, payload.members.map(String), payload.permission);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/personal') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { members?: unknown; on?: unknown };
        if (!Array.isArray(payload.members) || typeof payload.on !== 'boolean') {
          json(res, 400, { error: 'personal needs members and on: true or false' });
          return;
        }
        setPersonal(repo, payload.members.map(String), payload.on);
        json(res, 200, { ok: true });
        return;
      }

      // Runs the registry's own install line in a terminal you can watch, or opens its download page.
      if (req.method === 'POST' && url.pathname === '/api/install') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string };
        const install = getProvider((payload.provider ?? '').trim())?.install;
        if (!install) {
          json(res, 400, { error: 'crew has no install command for that provider' });
          return;
        }
        if (/^https?:\/\//.test(install)) openUrl(install);
        else openInTerminal({ cmd: install, args: [] }, repo);
        invalidateAuth();
        json(res, 202, { status: /^https?:/.test(install) ? 'browser' : 'terminal' });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/login') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string };
        const provider = (payload.provider ?? '').trim();
        const known = getProvider(provider);
        const command = known?.login;
        if (!known || !command) {
          json(res, 400, { error: `"${provider}" has no sign-in crew can drive` });
          return;
        }
        if (!which(known.bin)) {
          json(res, 400, { error: `${known.bin} is not installed` });
          return;
        }
        // A sign-in that asks with menus or hidden input gets a real terminal window.
        if (known.loginInTerminal) {
          openInTerminal(command, repo);
          json(res, 202, { provider, status: 'terminal', output: '', code: null });
          return;
        }
        const running = logins.get(provider);
        if (running && running.status === 'running') {
          json(res, 409, { error: `already signing into ${provider}`, login: loginState(running) });
          return;
        }

        const child = spawn(command.cmd, command.args, {
          cwd: repo,
          shell: command.shell ?? false,
          env: { ...process.env, NO_COLOR: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const login: Login = { provider, output: '', status: 'running', code: null, child };
        logins.set(provider, login);
        lastLogin = login;
        const collect = (chunk: Buffer) => {
          login.output += chunk.toString();
          if (login.output.length > 40_000) login.output = login.output.slice(-40_000);
        };
        child.stdout?.on('data', collect);
        child.stderr?.on('data', collect);
        child.on('close', (code) => {
          login.status = code === 0 ? 'done' : 'failed';
          login.code = code;
          // A finished sign-in changes what the CLIs report, so drop the cache.
          invalidateAuth();
        });
        child.on('error', (error) => {
          login.status = 'failed';
          login.output += `\n${error.message}`;
        });
        step('app', dim(`signing in ${provider}`));
        json(res, 202, loginState(login));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/login') {
        const provider = url.searchParams.get('provider') ?? '';
        json(res, 200, loginState(logins.get(provider)));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/login/input') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string; text?: string };
        const login = logins.get(payload.provider ?? '');
        if (!login || login.status !== 'running') {
          json(res, 404, { error: 'no sign-in is waiting for input' });
          return;
        }
        login.child.stdin?.write(`${(payload.text ?? '').trim()}\n`);
        json(res, 202, { sent: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/logout') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string };
        const provider = (payload.provider ?? '').trim();
        const known = getProvider(provider);
        if (!known?.logout || !which(known.bin)) {
          json(res, 400, { error: `crew cannot sign ${provider} out here` });
          return;
        }
        json(res, 200, { provider: await signOut(provider) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/say') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { to?: string; body?: string; run?: string };
        const to = (payload.to ?? '').trim();
        const body = (payload.body ?? '').trim();
        const path = dbPath(repo);
        if (!to || !body || !existsSync(path)) {
          json(res, 400, { error: 'a member and a message are required' });
          return;
        }
        const store = new Store(path);
        const run = payload.run ? store.getRun(payload.run) : store.latestRun();
        if (!run) {
          store.close();
          json(res, 404, { error: 'no run here' });
          return;
        }
        const rows = store.listMembers(run.id);
        const members = rows.map((m) => m.name);
        // "all" is the group chat: everyone reads it on their next turn.
        const targets = to === 'all' ? members : members.filter((name) => name === to);
        if (!targets.length) {
          store.close();
          json(res, 400, { error: `"${to}" is not in that run` });
          return;
        }
        if (run.status === 'running') {
          store.say(run.id, targets, body);
          store.close();
          json(res, 202, { queued: true, run: run.id, to });
          return;
        }
        store.close();
        // A finished thread is taken up again: same board, same agent sessions.
        if (active) {
          json(res, 409, { error: 'a run is already going' });
          return;
        }
        let config: Config;
        try {
          config = loadConfig(repo);
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'no crew.json' });
          return;
        }
        // The run's own order, which is a relay's order, not crew.json's.
        config = runConfig(config, rows);
        if (!config.members.length) {
          json(res, 400, { error: 'nobody from that run is still in crew.json' });
          return;
        }
        start(run.goal, (signal) => runTeam({ repo, goal: run.goal, config, resume: { runId: run.id, message: body, to }, signal }));
        json(res, 202, { continued: true, run: run.id, to });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/mode') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { mode?: string; run?: string };
        const mode = payload.mode;
        if (mode !== 'plan' && mode !== 'work') {
          json(res, 400, { error: 'mode must be plan or work' });
          return;
        }
        const path = dbPath(repo);
        if (!existsSync(path)) {
          json(res, 404, { error: 'no run here' });
          return;
        }
        const store = new Store(path);
        const run = payload.run ? store.getRun(payload.run) : store.latestRun();
        if (!run) {
          store.close();
          json(res, 404, { error: 'no such run' });
          return;
        }
        store.setRunMode(run.id, mode as RunMode);
        store.close();
        step('app', dim(`run ${run.id} switched to ${mode} mode`));
        json(res, 200, { run: run.id, mode });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/stop') {
        // Stops the run this server started: the calls in flight are killed and no new round starts.
        await readBody(req);
        if (!active) {
          json(res, 409, { error: 'no run is going' });
          return;
        }
        active.controller.abort();
        step('app', dim(`stop requested: ${active.goal}`));
        json(res, 202, { stopping: true, goal: active.goal });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/runs') {
        if (active) {
          json(res, 409, { error: 'a run is already going' });
          return;
        }
        const body = JSON.parse((await readBody(req)) || '{}') as {
          goal?: string;
          mode?: string;
          /** Who joins this run; default everyone in crew.json. */
          members?: string[];
          /** Per-member effort for this run, over crew.json's. */
          effort?: Record<string, string>;
          /** How the crew organises itself; in a relay, `members` is the order. */
          flow?: Flow;
          lead?: string;
        };
        const goal = (body.goal ?? '').trim();
        if (!goal) {
          json(res, 400, { error: 'a goal is required' });
          return;
        }
        if (body.mode !== undefined && body.mode !== 'plan' && body.mode !== 'work') {
          json(res, 400, { error: 'mode must be plan or work' });
          return;
        }
        let config: Config;
        try {
          config = loadConfig(repo);
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'no crew.json' });
          return;
        }

        if (body.members) {
          const picked = body.members.flatMap((name) => config.members.filter((m) => m.name === name));
          if (!picked.length) {
            json(res, 400, { error: 'pick at least one member of crew.json' });
            return;
          }
          config = { ...config, members: picked };
        }
        config = { ...config, members: config.members.map((m) => ({ ...m, effort: body.effort?.[m.name] ?? m.effort })) };
        try {
          resolveFlow(config, body.flow, body.lead);
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'bad flow' });
          return;
        }

        start(goal, (signal) => runTeam({ repo, goal, config, mode: body.mode as RunMode | undefined, flow: body.flow, lead: body.lead, signal }));
        json(res, 202, { started: true });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : 'server error' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** Serves the API and prints one JSON line with the URL: the native window reads it. */
export async function startUi(options: UiOptions): Promise<void> {
  const handle = await createUiServer(options);
  process.stdout.write(JSON.stringify({ url: handle.url, port: handle.port }) + '\n');

  await new Promise<void>((resolve) => {
    const stop = () => {
      handle.close().then(resolve);
      setTimeout(() => process.exit(0), 800).unref();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // The window holds our stdin: when it dies, even by SIGKILL, take the agents down with us.
    if (!process.stdin.isTTY) {
      process.stdin.on('end', () => {
        try {
          process.kill(-process.pid, 'SIGTERM');
        } catch {
          stop();
        }
      });
      process.stdin.resume();
    }
  });
}
