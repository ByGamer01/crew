import test from 'node:test';
import assert from 'node:assert/strict';
import { doneSummary, parseDirectives, stripProtocol } from '../src/protocol.ts';

const F = '```';

test('parses messages, task updates and done in one block', () => {
  const output = `Did the work.\n\n${F}buzon\nmsg ana: the endpoint already returns 402, see src/pay.ts\ntask 2 done: added the retry guard\ndone: nothing left on my side\n${F}`;
  const directives = parseDirectives(output);

  assert.equal(directives.length, 3);
  assert.deepEqual(directives[0], { kind: 'msg', to: 'ana', body: 'the endpoint already returns 402, see src/pay.ts' });
  assert.deepEqual(directives[1], { kind: 'task-done', id: 2, result: 'added the retry guard' });
  assert.deepEqual(directives[2], { kind: 'done', summary: 'nothing left on my side' });
});

test('keeps wrapped message lines in the body', () => {
  const output = `${F}buzon\nmsg bruno: first line\n  second line\ndone: ok\n${F}`;
  const [message] = parseDirectives(output);
  assert.equal(message.kind, 'msg');
  assert.equal(message.kind === 'msg' && message.body, 'first line\nsecond line');
});

test('reads a plan block from the leader', () => {
  const output = `${F}buzon\nplan bruno: add the retry guard in src/pay.ts\nplan carla: cover it with a test\ndone: plan ready\n${F}`;
  const directives = parseDirectives(output);
  assert.deepEqual(directives[0], { kind: 'plan', assignee: 'bruno', title: 'add the retry guard in src/pay.ts' });
  assert.deepEqual(directives[1], { kind: 'plan', assignee: 'carla', title: 'cover it with a test' });
});

test('ignores empty messages and survives a reply with no protocol', () => {
  assert.deepEqual(parseDirectives('I just talked, no block here.'), []);
  assert.deepEqual(parseDirectives(`${F}buzon\nmsg ana:\n${F}`), []);
});

test('strips the protocol block from the prose', () => {
  const output = `All good.\n\n${F}buzon\ndone: ok\n${F}`;
  assert.equal(stripProtocol(output), 'All good.');
});

test('doneSummary reads the last done line', () => {
  const output = `${F}buzon\ndone: first\n${F}\nmore prose`;
  assert.equal(doneSummary(output), 'first');
  assert.equal(doneSummary('nothing'), undefined);
});
