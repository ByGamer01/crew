import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { mcpCall, mcpTools } from '../src/mcp.ts';
import { Store } from '../src/db.ts';

// `crew mcp` is the team on MCP: one stdlib file, board and mailbox as tools.
// The unit half reads a real database; the protocol half talks to the server
// over stdio, the way a client does.

function repoWithRun(): string {
  const repo = mkdtempSync(join(tmpdir(), 'crew-mcp-'));
  writeFileSync(
    join(repo, 'crew.json'),
    JSON.stringify({ members: [{ name: 'claude', provider: 'claude', role: 'implementation' }] }),
  );
  const store = new Store(join(repo, '.crew', 'crew.db'));
  store.createRun('2026-12-13_10-00-00', 'make the tests pass', 'work');
  store.addMember('2026-12-13_10-00-00', { name: 'claude', provider: 'claude', model: null, role: 'implementation' });
  store.addTask('2026-12-13_10-00-00', 'fix divide', 'claude');
  store.send('2026-12-13_10-00-00', 'claude', 'human', 'tests are green now');
  store.close();
  return repo;
}

test('the tools are the ones a client sees', () => {
  assert.deepEqual(mcpTools(), ['crew_members', 'crew_status', 'crew_board', 'crew_mail', 'crew_say', 'crew_report']);
});

test('status names the run, its members and what is left', () => {
  const repo = repoWithRun();
  const text = mcpCall(repo, 'crew_status', {});
  assert.match(text, /make the tests pass/);
  assert.match(text, /claude \(claude\)/);
  assert.match(text, /1 in progress/);
});

test('status names a lead and the last check', () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-mcp-'));
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [{ name: 'claude', provider: 'claude' }] }));
  const store = new Store(join(repo, '.crew', 'crew.db'));
  store.createRun('2026-12-13_11-00-00', 'ship it', 'work', 'lead', 'claude');
  store.setCheck('2026-12-13_11-00-00', false);
  store.close();
  const text = mcpCall(repo, 'crew_status', {});
  assert.match(text, /lead: claude/);
  assert.match(text, /check failed/);
});

test('board and mailbox read the same rows the CLI prints', () => {
  const repo = repoWithRun();
  assert.match(mcpCall(repo, 'crew_board', {}), /#1 \[claimed by claude\] fix divide/);
  assert.match(mcpCall(repo, 'crew_mail', {}), /claude → human\n {4}tests are green now/);
});

test('say queues a message for a peer and refuses a stranger', () => {
  const repo = repoWithRun();
  assert.match(mcpCall(repo, 'crew_say', { to: 'claude', body: 'look at the diff' }), /queued/);
  const store = new Store(join(repo, '.crew', 'crew.db'));
  const last = store.messages('2026-12-13_10-00-00').at(-1);
  store.close();
  assert.equal(last?.body, 'look at the diff');
  assert.match(mcpCall(repo, 'crew_say', { to: 'nobody', body: 'hi' }), /is not in run/);
});

test('a repo without a database answers with instructions instead of throwing', () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-mcp-empty-'));
  assert.match(mcpCall(repo, 'crew_status', {}), /crew up/);
});

test('the protocol answers initialize, tools/list and tools/call over stdio', async () => {
  const repo = repoWithRun();
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), 'mcp'], {
    cwd: repo,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages: Array<Record<string, unknown>> = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      index = buffer.indexOf('\n');
    }
  });

  const send = (payload: unknown) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'crew_status', arguments: {} } });
  // Malformed requests get errors, and the server keeps answering after them.
  child.stdin.write('null\n');
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: null });
  send({ jsonrpc: '2.0', id: 5, method: 'ping' });

  const deadline = Date.now() + 10_000;
  while (!messages.some((m) => m.id === 5) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill();

  const init = messages.find((m) => m.id === 1) as { result: { protocolVersion: string; serverInfo: { name: string } } };
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'crew');

  const list = messages.find((m) => m.id === 2) as { result: { tools: Array<{ name: string }> } };
  assert.equal(list.result.tools.length, 6);

  const call = messages.find((m) => m.id === 3) as { result: { content: Array<{ text: string }> } };
  assert.match(call.result.content[0]?.text ?? '', /make the tests pass/);
  assert.ok(messages.some((m) => m.id === 4), 'a tools/call without params is answered');
  assert.deepEqual((messages.find((m) => m.id === 5) as { result: unknown }).result, {});
});

test('the board on MCP shows a task that waits and one that was dropped', () => {
  const repo = repoWithRun();
  const store = new Store(join(repo, '.crew', 'crew.db'));
  const waits = store.addTask('2026-12-13_10-00-00', 'test divide', 'claude', 'claude', false, 1);
  const dup = store.addTask('2026-12-13_10-00-00', 'fix divide again', null, 'claude');
  store.dropTask('2026-12-13_10-00-00', dup, 'duplicate of #1', 'claude');
  store.close();
  const board = mcpCall(repo, 'crew_board', {});
  assert.match(board, new RegExp(`#${waits} \\[claimed by claude, waits for #1\\] test divide`));
  assert.match(board, new RegExp(`#${dup} \\[dropped\\] fix divide again`));
});
