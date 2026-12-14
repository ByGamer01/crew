import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const crew = (cwd: string, ...args: string[]) => execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
  const member = (name: string) => ({ name, provider: 'custom', command: 'true' });
  writeFileSync(join(dir, 'crew.json'), JSON.stringify({ members: [member('ana'), member('bruno')] }));
  return dir;
}

test('crew mode switches the run it is given, not the latest', () => {
  const dir = repo();
  const store = new Store(join(dir, '.crew', 'crew.db'));
  store.createRun('2026-01-01_00-00-00', 'older', 'work');
  store.createRun('2026-01-02_00-00-00', 'latest', 'work');
  store.close();
  crew(dir, 'mode', 'plan', '2026-01-01_00-00-00');
  const after = new Store(join(dir, '.crew', 'crew.db'));
  assert.equal(after.getRun('2026-01-01_00-00-00')?.mode, 'plan');
  assert.equal(after.getRun('2026-01-02_00-00-00')?.mode, 'work');
  after.close();
});

test('--relay without an order leaves the goal alone', () => {
  const dir = repo();
  crew(dir, 'up', '--relay', 'Ship the export', '--dry-run');
  assert.match(readFileSync(join(dir, '.crew', 'prompts.md'), 'utf8'), /Goal the team shares: Ship the export/);
  // An order still works, before or after the goal.
  crew(dir, 'up', '--relay', 'bruno,ana', 'Ship it', '--dry-run');
  assert.match(readFileSync(join(dir, '.crew', 'prompts.md'), 'utf8'), /bruno → ana/);
});

test("crew log for one member shows its answers and what it did after asking", () => {
  const dir = repo();
  const turns = join(dir, '.crew', 'runs', '2026-01-01_00-00-00', 'turns');
  mkdirSync(turns, { recursive: true });
  for (const f of ['ana-00.md', 'ana-01-after.md', 'ana-01-answer-bruno.md', 'ana-bob-00.md', 'bruno-00.md']) writeFileSync(join(turns, f), `# ${f}\n`);
  const out = crew(dir, 'log', '2026-01-01_00-00-00', 'ana');
  for (const f of ['ana-00.md', 'ana-01-after.md', 'ana-01-answer-bruno.md']) assert.match(out, new RegExp(f));
  assert.doesNotMatch(out, /bruno-00|ana-bob/);
});

test('crew status marks a task that waits for another', () => {
  const dir = repo();
  const store = new Store(join(dir, '.crew', 'crew.db'));
  store.createRun('2026-01-01_00-00-00', 'goal', 'work');
  const first = store.addTask('2026-01-01_00-00-00', 'write the guard', 'ana');
  store.addTask('2026-01-01_00-00-00', 'test the guard', 'bruno', 'ana', true, first);
  store.close();
  assert.match(crew(dir, 'status'), new RegExp(`test the guard \\(waits for #${first}\\)`));
});

test('crew init leaves out a CLI that is signed out, and Ollama without a model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-init-'));
  const bin = mkdtempSync(join(tmpdir(), 'crew-bin-'));
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('claude', `case "$1" in auth) echo '{"loggedIn": false}';; *) echo 1.0;; esac`);
  stub('codex', `case "$2" in status) echo 'Logged in with ChatGPT';; *) echo 1.0;; esac`);
  stub('ollama', `case "$1" in list) echo 'NAME    ID    SIZE    MODIFIED';; *) echo 1.0;; esac`);
  const out = execFileSync(process.execPath, [CLI, 'init'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
  const members = JSON.parse(readFileSync(join(dir, 'crew.json'), 'utf8')).members.map((m: { name: string }) => m.name);
  assert.deepEqual(members, ['codex']);
  assert.match(out, /left out: .*claude \(not signed in.*ollama \(no model yet/);
});

test('crew status marks a dropped task apart from done work', () => {
  const dir = repo();
  const store = new Store(join(dir, '.crew', 'crew.db'));
  store.createRun('2026-01-01_00-00-00', 'goal', 'work');
  const id = store.addTask('2026-01-01_00-00-00', 'a duplicate', null, 'ana');
  store.dropTask('2026-01-01_00-00-00', id, 'duplicate', 'ana');
  store.close();
  assert.match(crew(dir, 'status'), new RegExp(`- #${id} unclaimed`));
});
