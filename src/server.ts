import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { Store, type RunMode } from './db.ts';
import { loadConfig, type Config } from './config.ts';
import { runTeam } from './run.ts';
import { authStatuses, invalidateAuth, loginCommand, logoutCommand, signOut } from './auth.ts';
import { which } from './providers.ts';
import { dim, ok, step, warn } from './ui.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, 'web', 'index.html');

export type UiOptions = {
  repo: string;
  port: number;
  open: boolean;
  /** Print one JSON line with the URL instead of human output: used by the desktop shell. */
  json?: boolean;
};

type ActiveRun = {
  id: string | null;
  goal: string;
  startedAt: string;
  error: string | null;
};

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
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/** The working-tree diff for the Changes tab; null when this is not a git repo. */
function repoDiff(repo: string) {
  const opts = { cwd: repo, encoding: 'utf8' as const, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] as const, maxBuffer: 16_000_000 };
  try {
    const stat = execFileSync('git', ['diff', 'HEAD', '--stat'], opts).trim();
    const patch = execFileSync('git', ['diff', 'HEAD'], opts);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], opts)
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

function dbPath(repo: string) {
  return join(repo, '.crew', 'crew.db');
}

/**
 * One sign-in at a time per provider. The CLI prints a URL and waits for the
 * code on stdin, which is exactly the shape an app can drive: keep the child
 * alive, show its output, forward what the user pastes.
 */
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

function statePayload(
  repo: string,
  wantedRun: string | null,
  active: ActiveRun | null,
  login: Login | undefined = undefined,
) {
  const path = dbPath(repo);
  let config: Config | null = null;
  try {
    config = loadConfig(repo);
  } catch {
    config = null;
  }

  if (!existsSync(path)) {
    return {
      repo,
      config,
      providers: authStatuses(),
      login: loginState(login),
      runs: [],
      run: null,
      report: '',
      active: null,
      hint: 'no runs yet',
    };
  }

  const store = new Store(path);
  const runs = store.listRuns();
  const runId = wantedRun ?? active?.id ?? runs[0]?.id ?? null;
  const run = runId ? store.getRun(runId) : undefined;
  if (!run) {
    store.close();
    return {
      repo,
      config,
      providers: authStatuses(),
      login: loginState(login),
      runs,
      run: null,
      report: '',
      active: null,
      hint: runs.length ? null : 'no runs yet',
    };
  }

  const payload = {
    repo,
    config,
    providers: authStatuses(),
    login: loginState(login),
    runs,
    active: active ? { id: active.id, goal: active.goal, startedAt: active.startedAt, error: active.error } : null,
    run: {
      id: run.id,
      goal: run.goal,
      status: run.status,
      mode: run.mode,
      started_at: run.started_at,
      ended_at: run.ended_at,
      members: store.listMembers(run.id),
      tasks: store.listTasks(run.id),
      messages: store.messages(run.id),
      turns: store.turns(run.id),
      questions: store.questionsForHuman(run.id),
      worktrees: store.listWorktrees(run.id).map((w) => ({ member: w.member, branch: w.branch })),
      spend: store.spend(run.id),
    },
    report: run.report ?? '',
    diff: repoDiff(repo),
    hint: null,
  };
  store.close();
  return payload;
}

export type UiHandle = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

/** Builds the app server without starting the browser, so tests can drive it. */
export async function createUiServer(options: UiOptions): Promise<UiHandle> {
  const { repo } = options;
  let active: ActiveRun | null = null;
  const logins = new Map<string, Login>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${options.port}`);

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!existsSync(INDEX)) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('ui assets missing');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(readFileSync(INDEX, 'utf8'));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        // The newest sign-in belongs to the state, so a native window gets it
        // from the same poll it already makes.
        const latest = [...logins.values()].sort((a, b) => Number(a.status === 'running') - Number(b.status === 'running')).pop();
        json(res, 200, statePayload(repo, url.searchParams.get('run'), active, latest));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/report') {
        const id = url.searchParams.get('run');
        const path = dbPath(repo);
        if (!id || !existsSync(path)) {
          json(res, 404, { error: 'no such run' });
          return;
        }
        const store = new Store(path);
        const run = store.getRun(id);
        store.close();
        if (!run) {
          json(res, 404, { error: 'no such run' });
          return;
        }
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
        res.end(run.report ?? '');
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers') {
        json(res, 200, { providers: authStatuses(url.searchParams.get('refresh') === '1') });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/login') {
        const payload = JSON.parse((await readBody(req)) || '{}') as { provider?: string };
        const provider = (payload.provider ?? '').trim();
        const command = loginCommand(provider);
        if (!command) {
          json(res, 400, { error: `"${provider}" has no sign-in crew can drive` });
          return;
        }
        if (!which(command.cmd)) {
          json(res, 400, { error: `${command.cmd} is not installed` });
          return;
        }
        const running = logins.get(provider);
        if (running && running.status === 'running') {
          json(res, 409, { error: `already signing into ${provider}`, login: loginState(running) });
          return;
        }

        const child = spawn(command.cmd, command.args, {
          cwd: repo,
          env: { ...process.env, NO_COLOR: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const login: Login = { provider, output: '', status: 'running', code: null, child };
        logins.set(provider, login);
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
        const command = logoutCommand(provider);
        if (!command || !which(command.cmd)) {
          json(res, 400, { error: `crew cannot sign ${provider} out here` });
          return;
        }
        spawnSync(command.cmd, command.args, { stdio: 'ignore' });
        json(res, 200, { provider: signOut(provider) });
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
        const run = payload.run ? store.getRun(payload.run) : (active?.id ? store.getRun(active.id) : store.latestRun());
        if (!run) {
          store.close();
          json(res, 404, { error: 'no run here' });
          return;
        }
        if (!store.listMembers(run.id).some((m) => m.name === to)) {
          store.close();
          json(res, 400, { error: `"${to}" is not in that run` });
          return;
        }
        store.say(run.id, to, body);
        store.close();
        json(res, 202, { queued: true, run: run.id, to });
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
        const run = payload.run
          ? store.getRun(payload.run)
          : active?.id
            ? store.getRun(active.id)
            : store.latestRun();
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

      if (req.method === 'POST' && url.pathname === '/api/runs') {
        if (active && active.id) {
          json(res, 409, { error: 'a run is already going', run: active.id });
          return;
        }
        const body = JSON.parse((await readBody(req)) || '{}') as { goal?: string; maxTurns?: number; maxUsd?: number; mode?: string };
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

        active = { id: null, goal, startedAt: new Date().toISOString(), error: null };
        step('app', dim(`run started: ${goal}`));

        runTeam({ repo, goal, config, maxTurns: body.maxTurns, maxUsd: body.maxUsd, mode: body.mode as RunMode | undefined })
          .then((result) => {
            ok(`run ${result.runId} finished`);
            if (active) active.id = result.runId;
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            warn(`run failed: ${message}`);
            if (active) active.error = message;
          })
          .finally(() => {
            // Keep the finished run id so the UI can point at it, but free the slot.
            const finished = active;
            active = null;
            if (!finished) return;
          });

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

export async function startUi(options: UiOptions): Promise<void> {
  const handle = await createUiServer(options);
  if (options.json) {
    process.stdout.write(JSON.stringify({ url: handle.url, port: handle.port }) + '\n');
  } else {
    ok(`crew ui on ${handle.url}`);
    line(dim('press ctrl-c to stop'));
  }

  if (options.open) opener(handle.url);

  await new Promise<void>((resolve) => {
    const stop = () => {
      handle.close().then(resolve);
      setTimeout(() => process.exit(0), 800).unref();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

function opener(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => warn(`open ${url} by hand`));
    child.unref();
  } catch {
    warn(`open ${url} by hand`);
  }
}

function line(text: string) {
  process.stdout.write(`${text}\n`);
}
