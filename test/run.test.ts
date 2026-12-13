import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { runTeam, type Config } from '../src/run.ts';

// The custom provider runs a shell command, so the whole loop can be exercised
// without calling a real agent.
const SPEAKS = "printf '%s\\n' '```buzon' 'msg ana: hola' 'done: ok' '```'";

const config: Config = {
  leader: 'ana',
  members: [
    { name: 'ana', provider: 'custom', command: SPEAKS },
    { name: 'bruno', provider: 'custom', command: SPEAKS },
  ],
  limits: { maxTurns: 2, timeoutSeconds: 30 },
};

test('runs a team end to end and leaves the leader with no unread mail', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'buzon-run-'));
  const result = await runTeam({ repo, goal: 'say hi', config });

  assert.ok(result.runId);
  assert.ok(existsSync(result.reportPath), 'report should exist');
  assert.equal(result.failures.length, 0);

  // The leader planned nothing, so the fallback created one task per teammate.
  assert.equal(result.tasks.length, 1);

  const turns = readdirSync(join(repo, '.buzon', 'runs', result.runId, 'turns'));
  assert.ok(turns.some((f) => f.startsWith('ana-')));
  assert.ok(turns.some((f) => f.startsWith('bruno-')));

  const report = readFileSync(result.reportPath, 'utf8');
  assert.match(report, /say hi/);
  assert.match(report, /bruno → ana|ana → ana/, 'mailbox should be in the report');

  const store = new Store(join(repo, '.buzon', 'buzon.db'));
  assert.equal(store.unreadFor(result.runId, 'ana').length, 0);
  assert.equal(store.getRun(result.runId)?.status, 'done');
  store.close();
});

test('a member that ignores the protocol is not called again', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'buzon-mute-'));
  const result = await runTeam({
    repo,
    goal: 'say nothing',
    config: {
      leader: 'ana',
      members: [
        { name: 'ana', provider: 'custom', command: 'echo silent' },
        { name: 'bruno', provider: 'custom', command: 'echo silent' },
      ],
      limits: { maxTurns: 3, timeoutSeconds: 30 },
    },
  });

  const store = new Store(join(repo, '.buzon', 'buzon.db'));
  const bruno = store.listMembers(result.runId).find((m) => m.name === 'bruno');
  assert.equal(bruno?.turns, 1, 'silent member runs once, not once per round');
  store.close();
});
