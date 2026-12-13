import test from 'node:test';
import assert from 'node:assert/strict';
import { peerPrompt } from '../src/prompt.ts';
import type { Config } from '../src/config.ts';

const config: Config = {
  members: [
    { name: 'ana', provider: 'claude' },
    { name: 'bruno', provider: 'agy' },
  ],
};

const base = {
  config,
  goal: 'ship it',
  member: config.members[0],
  board: '(empty)',
  inbox: '(no new messages)',
  mine: '',
  round: 2,
  maxTurns: 4,
};

test('a peer sees what the others did on their last turn', () => {
  const prompt = peerPrompt({ ...base, others: [{ name: 'bruno', text: 'added the retry guard in src/pay.ts' }] });
  assert.match(prompt, /What the others did/);
  assert.match(prompt, /bruno: added the retry guard/);
});

test('without a recap the section is absent', () => {
  assert.doesNotMatch(peerPrompt(base), /What the others did/);
});

test('worktrees change what the prompt says about the folder', () => {
  const prompt = peerPrompt({
    ...base,
    worktree: { branch: 'crew/r1/ana', path: '/tmp/r1/ana' },
  });
  assert.match(prompt, /your own copy of the repository/);
  assert.match(prompt, /crew\/r1\/ana/);
  assert.doesNotMatch(peerPrompt(base), /your own copy/);
});
