/**
 * The wire protocol between the orchestrator and an agent.
 *
 * Agents are ordinary CLI processes, so they cannot call back into crew.
 * Instead each reply ends with a fenced block the orchestrator parses:
 *
 *   ```crew
 *   task add cover the 402 path with a test
 *   task add for gemini: document the retry guard
 *   task claim 3
 *   task done 3: added the guard and one test in test/pay.test.ts
 *   msg bruno #3: the guard lives in src/pay.ts, reuse it
 *   msg claude: I left the docs alone, they need a different voice
 *   ask gemini: does the README already describe the retry rule?
 *   done: took the retry guard, left the docs to someone else
 *   ```
 *
 * Every member can add, claim and close tasks, hand a task to a teammate and
 * write to anybody else; the run's flow (peers, lead, relay) only changes what
 * the prompt asks of each one. Everything outside the block is prose for the
 * transcript.
 */

export type Directive =
  | { kind: 'msg'; to: string; taskId: number | null; body: string }
  | { kind: 'task-add'; title: string; unowned: boolean; for: string | null; after?: number }
  | { kind: 'task-claim'; id: number; for?: string }
  /** id null: the task this member added just above, in the same block. */
  | { kind: 'task-done'; id: number | null; result: string }
  | { kind: 'task-drop'; id: number; reason: string }
  | { kind: 'done'; summary: string }
  /** A question for a teammate, answered in the same round before the asker goes on. */
  | { kind: 'ask'; to: string; question: string };


const MSG = /^msg\s+([a-z0-9_-]+)(?:\s+#(\d+))?\s*:\s*(.*)$/i;
// `task add: x` is yours; `task add unowned: x` leaves it on the board for
// whoever wants it.
// `unowned` only counts before a colon: `task add open the modal` is a task called that.
const ADD = /^task\s+add\b\s*(?:\(?(unowned|open)\)?\s*:|:)?\s*([^:\s].*)$/i;
// `task add for gemini: x` hands the task to that teammate.
const ADD_FOR = /^task\s+add\s+(?:for\s+|@)([a-z0-9_-]+)\s*:\s*(.+)$/i;
// `task claim 3 for gemini` hands it to that teammate. A note after a colon is fine; other loose words are not a claim.
const CLAIM = /^task\s+claim\s+#?(\d+)(?:\s+(?:for\s+|@)([a-z0-9_-]+))?\s*(?::.*)?$/i;
const DONE_TASK = /^task\s+(?:done\s+#?(\d+)|#?(\d+)\s+done)\b\s*:?\s*(.*)$/i;
const DONE = /^done\s*:\s*(.*)$/i;
// Peers add tasks at once, so a guessed id can be a teammate's: no id closes the task added just above.
const DONE_ADDED = /^task\s+done\s*:\s*(.*)$/i;
const DROP = /^task\s+drop\s+#?(\d+)\s*(?::\s*(.*))?$/i;
const ASK = /^ask\s+([a-z0-9_-]+)\s*:\s*(.+)$/i;

/** What a reply says to people: everything before its last crew block, which is for crew. */
export function replyProse(output: string): string {
  const lines = output.split(/\r?\n/);
  let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^```crew$/i.test(lines[i].trim())) {
      cut = i;
      break;
    }
  }
  return lines.slice(0, cut).join('\n').trim();
}

/**
 * Parse the reply's crew block. The prompt asks for exactly one, at the end, so
 * only the last counts: an earlier one is an example in the prose, not an order.
 */
export function parseDirectives(output: string): Directive[] {
  const last = crewBlocks(output).at(-1);
  return last === undefined ? [] : parseBlock(last);
}

/**
 * The bodies of the reply's ```crew blocks. A fenced sample inside one (```sh
 * … ```) is part of it: only a bare fence at depth zero closes the block, or
 * one stuck to the end of the last line.
 */
function crewBlocks(output: string): string[] {
  const blocks: string[] = [];
  let body: string[] | null = null;
  let depth = 0;
  // The last bare fence of a block still open at the end: a sample left unclosed must not cost the block.
  let lastBare = -1;
  for (const line of output.split(/\r?\n/)) {
    const t = line.trim();
    if (body === null) {
      if (/```crew$/i.test(t)) {
        body = [];
        depth = 0;
        lastBare = -1;
      }
      continue;
    }
    if (t === '```') lastBare = body.length;
    // ```npm test``` on one line opens nothing.
    if (/^```\S/.test(t) && !(t.length > 3 && t.endsWith('```'))) depth++;
    else if (t === '```' && depth > 0) depth--;
    // A bare fence, or one stuck to the end of a text line; not ```npm test``` on its own line.
    else if (t.endsWith('```') && (t === '```' || !t.startsWith('```')) && depth === 0) {
      body.push(t.slice(0, -3));
      blocks.push(body.join('\n'));
      body = null;
      continue;
    }
    body.push(line);
  }
  if (body !== null && lastBare !== -1) blocks.push(body.slice(0, lastBare).join('\n'));
  return blocks;
}

function parseBlock(body: string): Directive[] {
  const out: Directive[] = [];
  let current: Directive | null = null;

  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trimEnd();
    let trimmed = line.trim();
    // `after #3` anywhere before the colon (`task add for x after #3:`, `task add after #3 for x:`)
    // makes the task wait for #3; without it the line parses as a plain add.
    const waits = /^(task\s+add\b[^:]*?)\s+after\s+#?(\d+)\b([^:]*):/i.exec(trimmed);
    const after = waits ? Number(waits[2]) : undefined;
    if (waits) trimmed = `${waits[1]}${waits[3]}:${trimmed.slice(waits[0].length)}`;

    if (!trimmed) {
      if (current?.kind === 'msg') current.body += '\n';
      continue;
    }

    const msg = MSG.exec(trimmed);
    if (msg) {
      current = { kind: 'msg', to: msg[1].toLowerCase(), taskId: msg[2] ? Number(msg[2]) : null, body: msg[3].trim() };
      out.push(current);
      continue;
    }

    const ask = ASK.exec(trimmed);
    if (ask) {
      current = { kind: 'ask', to: ask[1].toLowerCase(), question: ask[2].trim() };
      out.push(current);
      continue;
    }

    const claim = CLAIM.exec(trimmed);
    if (claim) {
      current = { kind: 'task-claim', id: Number(claim[1]), ...(claim[2] ? { for: claim[2].toLowerCase() } : {}) };
      out.push(current);
      continue;
    }

    const addFor = ADD_FOR.exec(trimmed);
    if (addFor) {
      current = { kind: 'task-add', title: addFor[2].trim(), unowned: false, for: addFor[1].toLowerCase(), ...(after ? { after } : {}) };
      out.push(current);
      continue;
    }

    const add = ADD.exec(trimmed);
    if (add) {
      current = { kind: 'task-add', title: add[2].trim(), unowned: Boolean(add[1]), for: null, ...(after ? { after } : {}) };
      out.push(current);
      continue;
    }

    const doneTask = DONE_TASK.exec(trimmed);
    if (doneTask) {
      current = { kind: 'task-done', id: Number(doneTask[1] ?? doneTask[2]), result: doneTask[3].trim() };
      out.push(current);
      continue;
    }

    const doneAdded = DONE_ADDED.exec(trimmed);
    if (doneAdded) {
      current = { kind: 'task-done', id: null, result: doneAdded[1].trim() };
      out.push(current);
      continue;
    }

    const drop = DROP.exec(trimmed);
    if (drop) {
      current = { kind: 'task-drop', id: Number(drop[1]), reason: (drop[2] ?? '').trim() };
      out.push(current);
      continue;
    }

    const done = DONE.exec(trimmed);
    if (done) {
      current = { kind: 'done', summary: done[1].trim() };
      out.push(current);
      continue;
    }

    // A plain line continues the directives that wrap: messages and results.
    // A stray line after a claim or a new task is ignored rather than glued to
    // the title, which is what happens when an agent adds prose in the block.
    if (current) {
      if (current.kind === 'msg') current.body += (current.body ? '\n' : '') + trimmed;
      else if (current.kind === 'ask') current.question += ' ' + trimmed;
      else if (current.kind === 'done') current.summary += ' ' + trimmed;
      else if (current.kind === 'task-done') current.result += ' ' + trimmed;
    }
  }

  return out.filter((d) => {
    switch (d.kind) {
      case 'msg':
        return d.body.trim().length > 0;
      case 'task-add':
        return d.title.length > 0;
      case 'task-done':
        return d.id === null || Number.isFinite(d.id);
      case 'task-drop':
        return Number.isFinite(d.id);
      case 'task-claim':
        return Number.isFinite(d.id);
      case 'done':
        return d.summary.trim().length > 0;
      case 'ask':
        return d.question.length > 0;
    }
  });
}
