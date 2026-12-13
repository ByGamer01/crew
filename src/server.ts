import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Store } from './db.ts';
import { loadConfig, type Config } from './config.ts';
import { runTeam } from './run.ts';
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

function dbPath(repo: string) {
  return join(repo, '.crew', 'crew.db');
}

function statePayload(repo: string, wantedRun: string | null, active: ActiveRun | null) {
  const path = dbPath(repo);
  let config: Config | null = null;
  try {
    config = loadConfig(repo);
  } catch {
    config = null;
  }

  if (!existsSync(path)) {
    return { repo, config, runs: [], run: null, report: '', active: null, hint: 'no runs yet' };
  }

  const store = new Store(path);
  const runs = store.listRuns();
  const runId = wantedRun ?? active?.id ?? runs[0]?.id ?? null;
  const run = runId ? store.getRun(runId) : undefined;
  if (!run) {
    store.close();
    return { repo, config, runs, run: null, report: '', active: null, hint: runs.length ? null : 'no runs yet' };
  }

  const payload = {
    repo,
    config,
    runs,
    active: active ? { id: active.id, goal: active.goal, startedAt: active.startedAt, error: active.error } : null,
    run: {
      id: run.id,
      goal: run.goal,
      status: run.status,
      started_at: run.started_at,
      ended_at: run.ended_at,
      members: store.listMembers(run.id),
      tasks: store.listTasks(run.id),
      messages: store.messages(run.id),
      turns: store.turns(run.id),
    },
    report: run.report ?? '',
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
        json(res, 200, statePayload(repo, url.searchParams.get('run'), active));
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

      if (req.method === 'POST' && url.pathname === '/api/runs') {
        if (active && active.id) {
          json(res, 409, { error: 'a run is already going', run: active.id });
          return;
        }
        const body = JSON.parse((await readBody(req)) || '{}') as { goal?: string; maxTurns?: number };
        const goal = (body.goal ?? '').trim();
        if (!goal) {
          json(res, 400, { error: 'a goal is required' });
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

        runTeam({ repo, goal, config, maxTurns: body.maxTurns })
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
