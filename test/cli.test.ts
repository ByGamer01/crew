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
