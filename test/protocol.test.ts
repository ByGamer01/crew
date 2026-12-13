import test from 'node:test';
import assert from 'node:assert/strict';
import { doneSummary, parseDirectives, stripProtocol } from '../src/protocol.ts';

const F = '```';

test('parses the whole peer vocabulary in one block', () => {
  const output = `Did the work.\n\n${F}buzon\ntask add: cover the 402 path\nrandom prose that must not glue to the title\ntask claim 3\ntask done 3: added the guard and one test\nmsg bruno #3: the guard lives in src/pay.ts\nmsg claude: docs are still free\ndone: took the retry guard\n${F}`;
  const directives = parseDirectives(output);

  assert.deepEqual(directives[0], { kind: 'task-add', title: 'cover the 402 path', unowned: false });
  assert.deepEqual(directives[1], { kind: 'task-claim', id: 3 });
  assert.deepEqual(directives[2], { kind: 'task-done', id: 3, result: 'added the guard and one test' });
  assert.deepEqual(directives[3], { kind: 'msg', to: 'bruno', taskId: 3, body: 'the guard lives in src/pay.ts' });
  assert.deepEqual(directives[4], { kind: 'msg', to: 'claude', taskId: null, body: 'docs are still free' });
  assert.deepEqual(directives[5], { kind: 'done', summary: 'took the retry guard' });
});

test('accepts task add without a colon', () => {
  const [directive] = parseDirectives(`${F}buzon\ntask add write the changelog\n${F}`);
  assert.deepEqual(directive, { kind: 'task-add', title: 'write the changelog', unowned: false });
});

test('a task can be left unowned for whoever wants it', () => {
  const [directive] = parseDirectives(`${F}buzon\ntask add unowned: docs for divide\n${F}`);
  assert.deepEqual(directive, { kind: 'task-add', title: 'docs for divide', unowned: true });
});

test('keeps wrapped message lines in the body', () => {
  const [message] = parseDirectives(`${F}buzon\nmsg bruno: first line\n  second line\ndone: ok\n${F}`);
  assert.equal(message.kind, 'msg');
  assert.equal(message.kind === 'msg' && message.body, 'first line\nsecond line');
});

test('does not treat a claim with extra words as a claim', () => {
  const directives = parseDirectives(`${F}buzon\ntask claim 3 please\n${F}`);
  assert.equal(directives.length, 0);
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
  assert.equal(doneSummary(`${F}buzon\ndone: first\n${F}\nmore prose`), 'first');
  assert.equal(doneSummary('nothing'), undefined);
});
