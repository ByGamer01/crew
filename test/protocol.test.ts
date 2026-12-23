import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDirectives, replyProse } from '../src/protocol.ts';

const F = '```';

test('parses the whole peer vocabulary in one block', () => {
  const output = `Did the work.\n\n${F}crew\ntask add: cover the 402 path\nrandom prose that must not glue to the title\ntask claim 3\ntask done 3: added the guard and one test\nmsg bruno #3: the guard lives in src/pay.ts\nmsg claude: docs are still free\ndone: took the retry guard\n${F}`;
  const directives = parseDirectives(output);

  assert.deepEqual(directives[0], { kind: 'task-add', title: 'cover the 402 path', unowned: false, for: null });
  assert.deepEqual(directives[1], { kind: 'task-claim', id: 3 });
  assert.deepEqual(directives[2], { kind: 'task-done', id: 3, result: 'added the guard and one test' });
  assert.deepEqual(directives[3], { kind: 'msg', to: 'bruno', taskId: 3, body: 'the guard lives in src/pay.ts' });
  assert.deepEqual(directives[4], { kind: 'msg', to: 'claude', taskId: null, body: 'docs are still free' });
  assert.deepEqual(directives[5], { kind: 'done', summary: 'took the retry guard' });
});

test('accepts task add without a colon', () => {
  const [directive] = parseDirectives(`${F}crew\ntask add write the changelog\n${F}`);
  assert.deepEqual(directive, { kind: 'task-add', title: 'write the changelog', unowned: false, for: null });
});

test('a task can be left unowned for whoever wants it', () => {
  const [directive] = parseDirectives(`${F}crew\ntask add unowned: docs for divide\n${F}`);
  assert.deepEqual(directive, { kind: 'task-add', title: 'docs for divide', unowned: true, for: null });
});

test('a task can be handed to a teammate by name', () => {
  const directives = parseDirectives(`${F}crew\ntask add for Gemini: document the guard\ntask add @codex: test it\ntask add for the docs: stays mine\n${F}`);
  assert.deepEqual(directives[0], { kind: 'task-add', title: 'document the guard', unowned: false, for: 'gemini' });
  assert.deepEqual(directives[1], { kind: 'task-add', title: 'test it', unowned: false, for: 'codex' });
  assert.deepEqual(directives[2], { kind: 'task-add', title: 'for the docs: stays mine', unowned: false, for: null });
});

test('a member can ask a teammate a question, wrapped over lines', () => {
  const [ask] = parseDirectives(`${F}crew\nask Gemini: does the README\n  describe the retry rule?\ndone: asked\n${F}`);
  assert.deepEqual(ask, { kind: 'ask', to: 'gemini', question: 'does the README describe the retry rule?' });
});

test('keeps wrapped message lines in the body', () => {
  const [message] = parseDirectives(`${F}crew\nmsg bruno: first line\n  second line\ndone: ok\n${F}`);
  assert.equal(message.kind, 'msg');
  assert.equal(message.kind === 'msg' && message.body, 'first line\nsecond line');
});

test('does not treat a claim with extra words as a claim', () => {
  const directives = parseDirectives(`${F}crew\ntask claim 3 please\ntask claim 3 for the docs\n${F}`);
  assert.equal(directives.length, 0);
});

test('a task on the board can be handed to a teammate, keeping its id', () => {
  const directives = parseDirectives(`${F}crew\ntask claim 3 for Gemini\ntask claim #4 @codex: it knows the parser\n${F}`);
  assert.deepEqual(directives, [{ kind: 'task-claim', id: 3, for: 'gemini' }, { kind: 'task-claim', id: 4, for: 'codex' }]);
});

test('ignores empty messages and survives a reply with no protocol', () => {
  assert.deepEqual(parseDirectives('I just talked, no block here.'), []);
  assert.deepEqual(parseDirectives(`${F}crew\nmsg ana:\n${F}`), []);
});

test('lines agents write in slightly different forms still count', () => {
  const directives = parseDirectives(`${F}crew\ntask done 3\ntask claim 4: mine now\ntask add open the modal\ntask add unowned: write docs\n${F}`);
  assert.deepEqual(directives, [
    { kind: 'task-done', id: 3, result: '' },
    { kind: 'task-claim', id: 4 },
    { kind: 'task-add', title: 'open the modal', unowned: false, for: null },
    { kind: 'task-add', title: 'write docs', unowned: true, for: null },
  ]);
});

test('only the last block counts, and a fenced sample inside it does not cut it short', () => {
  const reply = [
    'For example you could write:',
    `${F}crew`, 'task add: an example task', `${F}`,
    'Here is my real block:',
    `${F}crew`, 'msg ana: run this', `${F}sh`, 'npm test', `${F}`, 'and tell me', 'done: asked ana', `${F}`,
  ].join('\r\n');
  const directives = parseDirectives(reply);
  assert.equal(directives.length, 2);
  assert.equal(directives[0].kind, 'msg');
  assert.match((directives[0] as { body: string }).body, /npm test[\s\S]*and tell me/);
  assert.deepEqual(directives[1], { kind: 'done', summary: 'asked ana' });
});

test('a task can wait for another, with or without an owner', () => {
  const directives = parseDirectives(`${F}crew\ntask add after #3: test it\ntask add for codex after 3: document it\ntask add unowned after #4: release\ntask add after #4 for agy: test it too\ntask add: fix it after #3: not a dependency\n${F}`);
  assert.deepEqual(directives, [
    { kind: 'task-add', title: 'test it', unowned: false, for: null, after: 3 },
    { kind: 'task-add', title: 'document it', unowned: false, for: 'codex', after: 3 },
    { kind: 'task-add', title: 'release', unowned: true, for: null, after: 4 },
    { kind: 'task-add', title: 'test it too', unowned: false, for: 'agy', after: 4 },
    { kind: 'task-add', title: 'fix it after #3: not a dependency', unowned: false, for: null },
  ]);
});

test('a one-line fenced command or an unclosed sample does not cost the block', () => {
  const inline = parseDirectives(`${F}crew\ntask done 3: fixed\nmsg bob: run\n${F}npm test${F}\ndone: ok\n${F}`);
  assert.deepEqual(inline.map((d) => d.kind), ['task-done', 'msg', 'done']);
  const unclosed = parseDirectives(`${F}crew\ntask done 3: fixed\nmsg bob: try\n${F}js\nrun()\ndone: ok\n${F}`);
  assert.equal(unclosed[0].kind, 'task-done');
});

test('words that only start like task add are not tasks', () => {
  assert.deepEqual(parseDirectives(`${F}crew\ntask additional checks\ntask added: x\ntask add:\n${F}`), []);
});

test('task done without an id, and task drop', () => {
  assert.deepEqual(parseDirectives(`${F}crew\ntask add: write it\ntask done: wrote it\ntask drop #9: duplicates #10\ntask drop 4\n${F}`), [
    { kind: 'task-add', title: 'write it', unowned: false, for: null },
    { kind: 'task-done', id: null, result: 'wrote it' },
    { kind: 'task-drop', id: 9, reason: 'duplicates #10' },
    { kind: 'task-drop', id: 4, reason: '' },
  ]);
});

test('the answer a peer gives people is the prose before its crew block', () => {
  const reply = 'Hola, ¿qué tal?\n\n```sh\nls\n```\n\n```crew\ndone: a greeting\n```\n';
  assert.equal(replyProse(reply), 'Hola, ¿qué tal?\n\n```sh\nls\n```');
  assert.equal(replyProse('```crew\ndone: only the block\n```'), '');
  assert.equal(replyProse('no block at all'), 'no block at all');
});
