import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guessCheck, loadConfig } from '../src/config.ts';

// A seat can be pointed at a local model through its own environment, and only
// strings reach the child: anything else is a typo the loader drops.

function repoWith(config: unknown): string {
  const repo = mkdtempSync(join(tmpdir(), 'crew-config-'));
  writeFileSync(join(repo, 'crew.json'), JSON.stringify(config));
  return repo;
}

test('a member keeps its own environment', () => {
  const repo = repoWith({
    members: [
      {
        name: 'local',
        provider: 'claude',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_API_KEY: 'local' },
      },
    ],
  });
  const config = loadConfig(repo);
  assert.deepEqual(config.members[0]?.env, {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080',
    ANTHROPIC_API_KEY: 'local',
  });
});

test('non-string values are dropped, and an empty env disappears', () => {
  const repo = repoWith({
    members: [{ name: 'local', provider: 'claude', env: { PORT: 8080, NAME: 'ok' } }],
  });
  assert.deepEqual(loadConfig(repo).members[0]?.env, { NAME: 'ok' });

  const empty = repoWith({ members: [{ name: 'local', provider: 'claude', env: { PORT: 1 } }] });
  assert.equal(loadConfig(empty).members[0]?.env, undefined);
});

test('a member without env is untouched', () => {
  const repo = repoWith({ members: [{ name: 'claude', provider: 'claude' }] });
  assert.equal(loadConfig(repo).members[0]?.env, undefined);
});

test('member names must be unique, addressable and not reserved', () => {
  const bad = [[{ name: 'Ana' }], [{ name: 'ana' }, { name: 'ana' }], [{ name: 'all' }], [{ name: 'two words' }]];
  for (const members of bad) {
    assert.throws(() => loadConfig(repoWith({ members: members.map((m) => ({ ...m, provider: 'claude' })) })), /member name/);
  }
});

test("init drafts the project's own test command as the check", () => {
  const dir = (files: Record<string, string>) => {
    const d = mkdtempSync(join(tmpdir(), 'crew-check-'));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), body);
    return d;
  };
  assert.equal(guessCheck(dir({ 'package.json': '{"scripts":{"test":"node --test"}}' })), 'npm test');
  assert.equal(guessCheck(dir({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), undefined);
  assert.equal(guessCheck(dir({ 'package.json': '{not json', 'Cargo.toml': '' })), 'cargo test');
  assert.equal(guessCheck(dir({ 'pyproject.toml': '[tool.pytest.ini_options]' })), 'pytest');
  assert.equal(guessCheck(dir({ 'README.md': '' })), undefined);
});

test('crew.example.json loads as a real config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-example-'));
  writeFileSync(join(dir, 'crew.json'), readFileSync(new URL('../crew.example.json', import.meta.url), 'utf8'));
  const config = loadConfig(dir);
  assert.equal(config.flow, 'lead');
  assert.equal(config.check, 'npm test');
});
