import { writeFileSync } from 'node:fs';
// A stand-in for an agent CLI in the flow tests: it reads its prompt and
// answers with the protocol block a sensible member would write.
const prompt = process.argv[2] ?? '';
const me = /You are ([a-z0-9_-]+)/.exec(prompt)?.[1] ?? 'nobody';
const mine = [...(prompt.split('Your open tasks:')[1] ?? '').matchAll(/^- #(\d+) /gm)].map((m) => m[1]);
const lines = [];
// A member a test wants to finish last.
if (process.env.FAKE_SLOW) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
// A CLI whose plan ran out, in the rounds a test lists: it says so and exits with an error.
const round = prompt.includes('first round') ? '0' : /Round (\d+) of/.exec(prompt)?.[1];
if (process.env.FAKE_FAILS?.split(',').includes(round)) {
  console.log("You've hit your limit · resets 9pm");
  process.exit(1);
}

// Asked by a teammate: a plain answer, no block.
if (prompt.includes('is waiting for your answer')) {
  console.log(`${me} says the guard lives in src/pay.ts`);
  process.exit(0);
}
// Asked first, then going on with the answer in the same round.
if (prompt.includes('ask before you hand out') && prompt.includes('first round') && !prompt.includes('Answers to what you asked')) {
  console.log(['```crew', 'ask bruno: where does the guard live?', `done: ${me} asked first`, '```'].join('\n'));
  process.exit(0);
}
if (prompt.includes('Answers to what you asked')) {
  const answer = /- bruno: (.*)/.exec(prompt)?.[1] ?? 'no answer';
  console.log(['```crew', `task add for bruno: extend the guard (${answer})`, `done: ${me} used the answer`, '```'].join('\n'));
  process.exit(0);
}

if (prompt.includes('the lead of a crew') && prompt.includes('test once it exists')) {
  // The tests must wait for the guard: the board says which id the guard's task gets.
  const next = Number(/gets #(\d+)/.exec(prompt)?.[1]);
  if (prompt.includes('first round')) lines.push('task add for bruno: write the guard', `task add for cara after #${next}: test the guard`);
} else if (prompt.includes('the lead of a crew')) {
  if (prompt.includes('first round')) {
    lines.push('task add for bruno: write the guard', 'task add for cara: test the guard');
  } else if (prompt.includes('closed #1:') && !prompt.includes('- #3 ')) {
    // The first result is not good enough: one follow-up, then the lead is satisfied.
    lines.push('task add for bruno: round to cents');
  }
} else if (process.env.FAKE_TAKE && prompt.includes('first round')) {
  // A member that takes the goal as its own work instead of only answering it.
  lines.push(`task add: ${/Goal the team shares: (.*)/.exec(prompt)?.[1]}`);
} else if (prompt.includes('You go first')) {
  lines.push('task add for cara: document the guard', 'msg bruno: the design is in DESIGN.md');
} else if (prompt.includes('works after you')) {
  lines.push('msg cara: the guard is written');
}
// The project's check failed after it closed a task: now it really fixes it.
if (prompt.includes('failed after #')) writeFileSync('fixed', '');
for (const id of mine) lines.push(`task done ${id}: ${me} did it`);
// Work nobody owns: the lead hands it on, anyone else takes it.
for (const [, id, title] of prompt.matchAll(/^- #(\d+) \[unclaimed\] (.*)$/gm)) {
  if (!prompt.includes('the lead of a crew')) lines.push(`task claim ${id}`, `task done ${id}: ${me} did it`);
  else if (process.env.FAKE_HEIR) lines.push(`task drop ${id}: handed on`, `task add for ${process.env.FAKE_HEIR}: ${title}`);
  else lines.push(`task claim ${id} for cara`);
}
// You write to ana alone, then to everyone, while this member works.
if (process.env.FAKE_YOU === round) {
  const { Store } = await import('../src/db.ts');
  const store = new Store('.crew/crew.db');
  const run = store.latestRun().id;
  store.say(run, ['ana'], 'also log retries');
  store.say(run, ['ana', 'bruno', 'cara'], 'no rush');
  store.close();
}
if (prompt.includes('you: ')) lines.push(`msg human: ${me} read your follow-up`);
lines.push(`done: ${me} took its turn`);

console.log(['```crew', ...lines, '```'].join('\n'));
