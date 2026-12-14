// `crew mcp`: the team as Model Context Protocol tools over stdin/stdout.
//
// One file, standard library only: the assistant you already use can
// ask the crew what it is doing, read the board and the mailbox, and leave a
// message for a peer, without crew learning a new protocol internally.
//
// The transport is newline-delimited JSON-RPC 2.0, which is what MCP uses on
// stdio. Nothing is written to stdout except protocol messages: the CLI prints
// its startup line on stderr.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Store } from './db.ts';
import { loadConfig } from './config.ts';

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;
  } catch {
    return '0.0.0';
  }
})();

type Id = string | number | null;
type Rpc = { jsonrpc?: string; id?: Id; method?: string; params?: Record<string, unknown> };

const PROTOCOL = '2025-06-18';

const TOOLS = [
  {
    name: 'crew_members',
    description: 'Who is in the team, straight from crew.json: name, provider, model and role. Works before any run exists.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'crew_status',
    description:
      'What the current crew run is doing: goal, status, mode, members, rounds, spend, and how many tasks are open, claimed and done. Start here.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'Run id; defaults to the latest run.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'crew_board',
    description: 'The shared board of a run: every task with its owner, its status and the result the owner wrote.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'Run id; defaults to the latest run.' },
        status: { type: 'string', enum: ['all', 'unclaimed', 'claimed', 'done'], description: 'Filter; defaults to all.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'crew_mail',
    description: 'The mailbox of a run, newest first: who wrote to whom, on which task, and what they said.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'Run id; defaults to the latest run.' },
        limit: { type: 'number', description: 'How many messages; defaults to 20.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'crew_say',
    description:
      'Leave a message for one peer of the crew. It is read at the start of that peer\'s next turn, never mid-turn.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Member name, as crew_status lists it.' },
        body: { type: 'string', description: 'The message.' },
        run: { type: 'string', description: 'Run id; defaults to the latest run.' },
      },
      required: ['to', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'crew_report',
    description: 'The final report of a run, written by crew when the run ended.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'Run id; defaults to the latest run.' },
      },
      additionalProperties: false,
    },
  },
] as const;

function openStore(repo: string): Store | string {
  const path = join(repo, '.crew', 'crew.db');
  if (!existsSync(path)) return `no run in ${repo}: .crew/crew.db does not exist yet. Run \`crew up "<goal>"\` first.`;
  try {
    return new Store(path);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

type Run = NonNullable<ReturnType<Store['getRun']>>;

function pickRun(store: Store, id: unknown): Run | string {
  const wanted = typeof id === 'string' && id ? store.getRun(id) : store.latestRun();
  if (!wanted) return typeof id === 'string' && id ? `run ${id} not found` : 'no run yet';
  return wanted;
}

function status(repo: string, args: Record<string, unknown>): string {
  const opened = openStore(repo);
  if (typeof opened === 'string') return opened;
  const run = pickRun(opened, args.run);
  if (typeof run === 'string') {
    opened.close();
    return run;
  }
  const tasks = opened.listTasks(run.id);
  const members = opened.listMembers(run.id);
  const spend = opened.spend(run.id);
  const rounds = opened.turns(run.id).reduce((max, turn) => Math.max(max, turn.n), 0);
  const money = spend.costUsd === null ? `${spend.input + spend.cacheRead + spend.cacheWrite + spend.output} tokens` : `$${spend.costUsd.toFixed(2)}`;
  const lines = [
    `run ${run.id}`,
    `goal: ${run.goal}`,
    `status: ${run.status} · mode: ${run.mode}${run.flow === 'lead' ? ` · lead: ${run.lead}` : run.flow === 'relay' ? ' · relay' : ''} · started ${run.started_at}${run.ended_at ? ` · ended ${run.ended_at}` : ''}${run.check_passed !== null ? ` · check ${run.check_passed ? 'passed' : 'failed'}` : ''}`,
    `rounds: ${rounds} · calls: ${spend.calls} · spent: ${money}`,
    '',
    'members:',
    ...members.map((m) => `  ${m.name} (${m.provider}) turns ${m.turns}`),
    '',
    `tasks: ${tasks.filter((t) => t.status === 'done').length} done · ${tasks.filter((t) => t.status !== 'done' && t.assignee).length} in progress · ${tasks.filter((t) => t.status !== 'done' && !t.assignee).length} unclaimed`,
  ];
  const waiting = opened.questionsForHuman(run.id).length;
  if (waiting) lines.push(`questions waiting for a human: ${waiting}`);
  opened.close();
  return lines.join('\n');
}

function board(repo: string, args: Record<string, unknown>): string {
  const opened = openStore(repo);
  if (typeof opened === 'string') return opened;
  const run = pickRun(opened, args.run);
  if (typeof run === 'string') {
    opened.close();
    return run;
  }
  const filter = typeof args.status === 'string' ? args.status : 'all';
  const all = opened.listTasks(run.id);
  // Same words as the board the agents read: a wait while its task is open, a drop apart from done work.
  const label = (task: (typeof all)[number]) => {
    if (task.status === 'done') return task.result?.startsWith('dropped by ') ? 'dropped' : 'done';
    const owner = task.assignee ? `claimed by ${task.assignee}` : 'unclaimed';
    const waits = task.after && all.some((t) => t.id === task.after && t.status === 'open');
    return waits ? `${owner}, waits for #${task.after}` : owner;
  };
  const tasks = all.filter((task) => {
    if (filter === 'unclaimed') return task.status !== 'done' && !task.assignee;
    if (filter === 'claimed') return task.status !== 'done' && Boolean(task.assignee);
    if (filter === 'done') return task.status === 'done';
    return true;
  });
  opened.close();
  if (!tasks.length) return `the board is empty (${filter})`;
  return tasks
    .map((task) => `#${task.id} [${label(task)}] ${task.title}${task.result ? `\n    → ${task.result}` : ''}`)
    .join('\n');
}

function mail(repo: string, args: Record<string, unknown>): string {
  const opened = openStore(repo);
  if (typeof opened === 'string') return opened;
  const run = pickRun(opened, args.run);
  if (typeof run === 'string') {
    opened.close();
    return run;
  }
  const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 200) : 20;
  const messages = opened.messages(run.id, limit);
  opened.close();
  if (!messages.length) return 'the mailbox is empty';
  return messages
    .slice()
    .reverse()
    .map((m) => `${m.created_at} ${m.from_name} → ${m.to_name}${m.task_id ? ` #${m.task_id}` : ''}\n    ${m.body}`)
    .join('\n');
}

function say(repo: string, args: Record<string, unknown>): string {
  const to = typeof args.to === 'string' ? args.to.trim() : '';
  const body = typeof args.body === 'string' ? args.body.trim() : '';
  if (!to || !body) return 'both "to" and "body" are required';
  const opened = openStore(repo);
  if (typeof opened === 'string') return opened;
  const run = pickRun(opened, args.run);
  if (typeof run === 'string') {
    opened.close();
    return run;
  }
  if (!opened.listMembers(run.id).some((member) => member.name === to)) {
    opened.close();
    return `"${to}" is not in run ${run.id}; crew_status lists the members`;
  }
  opened.say(run.id, [to], body);
  opened.close();
  return run.status === 'running'
    ? `message for ${to} queued in ${run.id}, read at the start of its next turn`
    : `message for ${to} queued in ${run.id}, but that run is closed: nobody will read it`;
}

function members(repo: string): string {
  try {
    const config = loadConfig(repo);
    return config.members
      .map((m) => `${m.name} (${m.provider}${m.model ? ` · ${m.model}` : ''})${m.role ? ` — ${m.role}` : ''}`)
      .join('\n');
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function report(repo: string, args: Record<string, unknown>): string {
  const opened = openStore(repo);
  if (typeof opened === 'string') return opened;
  const run = pickRun(opened, args.run);
  if (typeof run === 'string') {
    opened.close();
    return run;
  }
  opened.close();
  return run.report?.trim() ? run.report : `run ${run.id} has no report yet (status: ${run.status})`;
}

const HANDLERS: Record<string, (repo: string, args: Record<string, unknown>) => string> = {
  crew_members: (repo) => members(repo),
  crew_status: status,
  crew_board: board,
  crew_mail: mail,
  crew_say: say,
  crew_report: report,
};

function reply(id: Id, result: unknown) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id: Id, code: number, message: string) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

function callTool(repo: string, id: Id, params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : '';
  const handler = HANDLERS[name];
  if (!handler) return replyError(id, -32602, `unknown tool "${name}"`);
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  try {
    reply(id, { content: [{ type: 'text', text: handler(repo, args) }] });
  } catch (error) {
    reply(id, {
      content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    });
  }
}

/** Serve the crew over MCP on stdin/stdout until the client closes the pipe. */
export function serveMcp(repo: string): void {
  process.stderr.write(`crew mcp ${VERSION}: board and mailbox of ${repo} on stdio\n`);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    let message: Rpc;
    try {
      message = JSON.parse(line) as Rpc;
    } catch {
      replyError(null, -32700, 'that is not JSON');
      return;
    }
    // `null`, an array or a number parse as JSON too; a client mistake must not kill the server.
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      replyError(null, -32600, 'a request is a JSON object');
      return;
    }
    const { id = null, method } = message;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    if (id === null && method && method.startsWith('notifications/')) return;
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'crew', version: VERSION },
          instructions:
            'The crew is a team of local agent CLIs working on this repo. crew_status shows the run; crew_board and crew_mail show what it did; crew_say leaves a message a peer reads on its next turn.',
        });
        return;
      case 'ping':
        reply(id, {});
        return;
      case 'tools/list':
        reply(id, { tools: TOOLS });
        return;
      case 'tools/call':
        callTool(repo, id, params);
        return;
      case 'resources/list':
      case 'prompts/list':
        reply(id, { resources: [], prompts: [] });
        return;
      default:
        if (id !== null) replyError(id, -32601, `"${method}" is not supported by crew mcp`);
    }
  });
  lines.on('close', () => process.exit(0));
}

/** Only used by tests: the tools a client sees. */
export function mcpTools() {
  return TOOLS.map((tool) => tool.name);
}

/** Only used by tests: run one tool the way the protocol would. */
export function mcpCall(repo: string, name: string, args: Record<string, unknown>): string {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`unknown tool "${name}"`);
  return handler(repo, args);
}
