import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { invoke, runShell } from '../src/invoke.ts';

// A shell that starts another shell, as a custom command or a CLI's tool does:
// the inner one writes the file only if it outlives the outer one's timeout.
const lingering = (marker: string) => `sh -c 'sleep 1; touch ${marker}'; true`;

test('a timed-out call takes the processes it started down with it', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-kill-'));
  const marker = join(dir, 'still-running');
  const call = await invoke({
    member: { name: 'ana', provider: 'custom', command: lingering(marker) },
    prompt: 'go',
    repo: dir,
    timeoutSeconds: 0.3,
  });
  assert.match(call.error ?? '', /timed out/);
  await sleep(1300);
  assert.ok(!existsSync(marker), 'the shell child was killed with the shell');
});

test('a timed-out check takes the processes it started down with it', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-kill-'));
  const marker = join(dir, 'still-running');
  const result = await runShell(lingering(marker), dir, 300);
  assert.equal(result.ok, false);
  assert.match(result.output, /timed out/);
  await sleep(1300);
  assert.ok(!existsSync(marker));
});

test('a CLI that prints its JSON on stderr is still read', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-stderr-'));
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\necho '{"type":"result","result":"done here","session_id":"s9","total_cost_usd":0.05,"usage":{}}' >&2\n`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ''}`;
  try {
    const call = await invoke({ member: { name: 'ana', provider: 'claude' }, prompt: 'go', repo: dir, timeoutSeconds: 10 });
    assert.equal(call.error, null);
    assert.equal(call.text, 'done here');
    assert.equal(call.session, 's9');
    assert.equal(call.usage?.costUsd, 0.05);
  } finally {
    process.env.PATH = previous;
  }
});
