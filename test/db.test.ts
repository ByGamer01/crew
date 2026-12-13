import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';

function store() {
  const s = new Store(':memory:');
  s.createRun('r1', 'ship it');
  s.addMember('r1', { name: 'ana', provider: 'claude', model: null, role: 'leader' });
  s.addMember('r1', { name: 'bruno', provider: 'agy', model: null, role: null });
  return s;
}

test('tasks start open and close with a result', () => {
  const s = store();
  s.addTask('r1', 'guard the endpoint', 'bruno');
  const [task] = s.openTasksFor('r1', 'bruno');
  assert.equal(task.title, 'guard the endpoint');

  s.completeTask('r1', task.id, 'done in src/pay.ts');
  assert.equal(s.openTasksFor('r1', 'bruno').length, 0);
  assert.equal(s.listTasks('r1')[0].result, 'done in src/pay.ts');
  s.close();
});

test('mail is unread once and only for its recipient', () => {
  const s = store();
  s.send('r1', 'ana', 'bruno', 'the endpoint already returns 402');
  const unread = s.unreadFor('r1', 'bruno');
  assert.equal(unread.length, 1);
  assert.equal(s.unreadFor('r1', 'ana').length, 0);

  s.markRead(unread.map((m) => m.id));
  assert.equal(s.unreadFor('r1', 'bruno').length, 0);
  assert.equal(s.messages('r1').length, 1);
  s.close();
});

test('turns are counted per member', () => {
  const s = store();
  s.recordTurn('r1', 'bruno', 1, 0, null, new Date().toISOString());
  s.bumpTurns('r1', 'bruno');
  const member = s.listMembers('r1').find((m) => m.name === 'bruno');
  assert.equal(member?.turns, 1);
  assert.equal(s.turns('r1').length, 1);
  s.close();
});
