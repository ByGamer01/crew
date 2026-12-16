import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authStatus, invalidateAuth } from '../src/auth.ts';
import { addMember, loadConfig } from '../src/config.ts';
import { getProvider, removeUserProvider, saveUserProvider, userProviderSpecs } from '../src/providers.ts';
import { createUiServer } from '../src/server.ts';

// Every test here writes the user's providers file into a scratch home.
process.env.CREW_HOME = mkdtempSync(join(tmpdir(), 'crew-home-'));

test('a provider of your own is saved, runs its command and reports its status', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'crew-mine-'));
  const agent = join(bin, 'my-agent');
  writeFileSync(agent, '#!/bin/sh\necho "ok"\n', { mode: 0o755 });
  saveUserProvider({ id: 'Mine', label: 'My agent', run: `${agent} --print {prompt}`, status: 'echo pat@example.com' });
  invalidateAuth();
  try {
    const mine = getProvider('mine');
    assert.equal(mine?.label, 'My agent');
    assert.equal(mine?.user, true);
    const call = mine!.build("it's here", { repo: '.', permission: 'edits' });
    assert.equal(call.shell, true);
    assert.equal(call.cmd, `${agent} --print 'it'\\''s here'`);

    const auth = await authStatus('mine');
    assert.equal(auth.installed, true);
    assert.equal(auth.signedIn, true);
    assert.equal(auth.account, 'pat@example.com');
  } finally {
    removeUserProvider('mine');
  }
  assert.equal(getProvider('mine'), undefined);
});

test('without {prompt} the prompt goes on stdin, and bad specs are refused', () => {
  saveUserProvider({ id: 'piped', run: 'my-agent -' });
  try {
    assert.equal(getProvider('piped')!.build('hello', { repo: '.', permission: 'edits' }).stdin, 'hello');
    assert.throws(() => saveUserProvider({ id: 'claude', run: 'x {prompt}' }), /built-in/);
    assert.throws(() => saveUserProvider({ id: 'a b', run: 'x' }), /a-z/);
    assert.throws(() => saveUserProvider({ id: 'empty', run: ' ' }), /required/);
    assert.deepEqual(userProviderSpecs().map((p) => p.id), ['piped']);
  } finally {
    removeUserProvider('piped');
  }
});

test('a seat is added to crew.json under a free name, keeping the rest of the file', () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-seat-'));
  writeFileSync(join(repo, 'crew.json'), JSON.stringify({ members: [{ name: 'claude', provider: 'claude' }], limits: { maxTurns: 2 } }));
  assert.equal(addMember(repo, 'claude'), 'claude-2');
  assert.equal(addMember(repo, 'ollama'), 'ollama');
  const config = loadConfig(repo);
  assert.deepEqual(config.members.map((m) => m.name), ['claude', 'claude-2', 'ollama']);
  assert.equal(JSON.parse(readFileSync(join(repo, 'crew.json'), 'utf8')).limits.maxTurns, 2);
});

test('the window adds providers and seats through the local API', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-api-providers-'));
  const ui = await createUiServer({ repo, port: 0 });
  const post = (path: string, body: unknown) =>
    fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/providers', { id: 'x y', run: 'x' })).status, 400);
    const saved = (await (await post('/api/providers', { id: 'mine', label: 'Mine', run: 'my-agent {prompt}' })).json()) as any;
    assert.ok(saved.providers.some((p: any) => p.id === 'mine' && p.user && p.terminal));

    assert.equal((await post('/api/members', { provider: 'nope' })).status, 400);
    assert.equal((await post('/api/install', { provider: 'mine' })).status, 400);
    assert.deepEqual(await (await post('/api/members', { provider: 'mine' })).json(), { name: 'mine' });
    assert.deepEqual(loadConfig(repo).members.map((m) => [m.name, m.provider]), [['mine', 'mine']]);

    await post('/api/providers/remove', { id: 'mine' });
    assert.equal(getProvider('mine'), undefined);
  } finally {
    await ui.close();
  }
});

test('every built-in provider builds a call, and the new outputs parse', async () => {
  const { PROVIDERS, parseOutput } = await import('../src/providers.ts');
  for (const p of PROVIDERS) {
    const call = p.build('hi', { repo: '.', permission: 'edits', model: 'm', effort: p.efforts?.[0] });
    assert.ok(call.cmd, `${p.id} has a command`);
    if (p.id !== 'custom' && p.id !== 'ollama') assert.ok(JSON.stringify(call).includes('hi'), `${p.id} passes the prompt`);
  }
  const qwen = JSON.stringify([{ type: 'system' }, { type: 'result', result: 'done', session_id: 's1' }]);
  assert.deepEqual(parseOutput('qwen', qwen), { text: 'done', session: 's1', usage: null });
  assert.equal(parseOutput('droid', '{"result":"ok","session_id":"d1"}').session, 'd1');
  assert.equal(parseOutput('gemini', '{"response":"yo"}').text, 'yo');
  assert.equal(parseOutput('openclaw', '{"payloads":[{"text":"a"},{"text":"b"}]}').text, 'a\nb');
  assert.equal(parseOutput('kimi', 'plain text').text, 'plain text');
  const vibe = JSON.stringify([
    { type: 'message', role: 'user', sessionId: 'v1', content: [{ type: 'text', text: 'hola' }] },
    { type: 'reasoning', sessionId: 'v1', text: 'thinking out loud' },
    { type: 'message', role: 'assistant', sessionId: 'v1', content: [{ type: 'text', text: 'hola' }] },
  ]);
  assert.deepEqual(parseOutput('mistral', vibe), { text: 'hola', session: 'v1', usage: null }, 'the reply, not the reasoning or the prompt');
});
