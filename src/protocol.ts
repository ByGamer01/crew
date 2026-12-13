/**
 * The wire protocol between the orchestrator and an agent.
 *
 * Agents are ordinary CLI processes, so they cannot call back into buzon.
 * Instead each reply ends with a fenced block the orchestrator parses:
 *
 *   ```buzon
 *   msg bruno: the endpoint already returns 402, see src/api/pay.ts
 *   task 2 done: added the retry guard and a test
 *   done: nothing left on my side
 *   ```
 *
 * Everything outside the block is treated as prose for the transcript.
 */

export type Directive =
  | { kind: 'msg'; to: string; body: string }
  | { kind: 'plan'; assignee: string; title: string }
  | { kind: 'task-done'; id: number; result: string }
  | { kind: 'done'; summary: string };

const FENCE = /```buzon[ \t]*\r?\n([\s\S]*?)```/gi;

const MSG = /^msg\s+([a-z0-9_-]+)\s*:\s*(.*)$/i;
const PLAN = /^plan\s+([a-z0-9_-]+)\s*:\s*(.*)$/i;
const TASK = /^task\s+(\d+)\s+done\s*:\s*(.*)$/i;
const DONE = /^done\s*:\s*(.*)$/i;

/** Pull the protocol blocks out of an agent reply and parse them in order. */
export function parseDirectives(output: string): Directive[] {
  const directives: Directive[] = [];
  for (const match of output.matchAll(FENCE)) {
    const body = match[1] ?? '';
    directives.push(...parseBlock(body));
  }
  return directives;
}

function parseBlock(body: string): Directive[] {
  const out: Directive[] = [];
  let current: Directive | null = null;

  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      if (current && 'body' in current) current.body += '\n';
      continue;
    }

    const msg = MSG.exec(trimmed);
    if (msg) {
      current = { kind: 'msg', to: msg[1].toLowerCase(), body: msg[2].trim() };
      out.push(current);
      continue;
    }

    const plan = PLAN.exec(trimmed);
    if (plan) {
      current = { kind: 'plan', assignee: plan[1].toLowerCase(), title: plan[2].trim() };
      out.push(current);
      continue;
    }

    const task = TASK.exec(trimmed);
    if (task) {
      current = { kind: 'task-done', id: Number(task[1]), result: task[2].trim() };
      out.push(current);
      continue;
    }

    const done = DONE.exec(trimmed);
    if (done) {
      current = { kind: 'done', summary: done[1].trim() };
      out.push(current);
      continue;
    }

    // A plain line continues whatever came before it.
    if (current) {
      if ('body' in current) current.body += (current.body ? '\n' : '') + trimmed;
      else if (current.kind === 'done') current.summary += ' ' + trimmed;
      else if (current.kind === 'task-done') current.result += ' ' + trimmed;
    }
  }

  return out.filter((d) => {
    if (d.kind === 'msg') return d.body.trim().length > 0;
    if (d.kind === 'plan') return d.title.length > 0;
    if (d.kind === 'task-done') return Number.isFinite(d.id);
    return d.summary.trim().length > 0;
  });
}

/** The reply with the protocol blocks removed, for transcripts and reports. */
export function stripProtocol(output: string): string {
  return output.replace(FENCE, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** First `done:` summary in a reply, if the agent closed its turn. */
export function doneSummary(output: string): string | undefined {
  const done = parseDirectives(output).filter((d) => d.kind === 'done').pop();
  return done && done.kind === 'done' ? done.summary : undefined;
}
