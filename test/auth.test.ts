import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authStatus, authStatuses, invalidateAuth, vibeProbe } from '../src/auth.ts';
import { getProvider } from '../src/providers.ts';
import { createUiServer } from '../src/server.ts';

/** Fake CLIs, so the status and the sign-in flow are tested without real accounts. */
function fakeBin(scripts: Record<string, string>, only = false): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'crew-auth-'));
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(dir, name);
    writeFileSync(path, body, { mode: 0o755 });
  }
  const previous = process.env.PATH;
  // `only` empties the rest of PATH, so "not installed" is testable on a
  // machine where the real CLI is installed.
  process.env.PATH = only ? dir : `${dir}:${previous ?? ''}`;
  invalidateAuth();
  return {
    dir,
    restore: () => {
      process.env.PATH = previous;
      invalidateAuth();
    },
  };
}

const claudeScript = `#!/bin/sh
case "$1" in
  auth)
    if [ "$2" = "status" ]; then
      printf '%s\\n' '{"loggedIn":true,"email":"ana@example.com","subscriptionType":"max","loginExpiresAt":"2027-01-01T00:00:00.000Z"}'
      exit 0
    fi
    if [ "$2" = "login" ]; then
      printf 'Open this URL: https://example.test/auth\\n'
      read code
      printf 'got %s\\n' "$code"
      exit 0
    fi
    ;;
esac
exit 1
`;

const agyScript = `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf 'Signed in as beto@example.com (Google OAuth).\\n'
  exit 0
fi
exit 1
`;

test('claude is asked about its own session instead of guessing', async () => {
  const fake = fakeBin({ claude: claudeScript });
  try {
    const auth = await authStatus('claude');
    assert.equal(auth.installed, true);
    assert.equal(auth.signedIn, true);
    assert.equal(auth.account, 'ana@example.com');
    assert.equal(auth.plan, 'max');
    assert.match(auth.note ?? '', /expires 2027-01-01/);
  } finally {
    fake.restore();
  }
});

test('agy is signed in when its own status command says so', async () => {
  const fake = fakeBin({ agy: agyScript });
  try {
    const auth = await authStatus('agy');
    assert.equal(auth.signedIn, true);
    assert.equal(auth.account, 'beto@example.com');
  } finally {
    fake.restore();
  }
});

test('a CLI that is not installed is not reported as signed out', async () => {
  const fake = fakeBin({}, true);
  try {
    const auth = await authStatus('claude');
    assert.equal(auth.installed, false);
    assert.equal(auth.signedIn, null);
    assert.equal(auth.note, 'not installed');
  } finally {
    fake.restore();
  }
});

test('ollama has no account to sign into, and custom is left alone', async () => {
  const fake = fakeBin({ ollama: '#!/bin/sh\n[ "$1" = list ] && printf "NAME ID\\nqwen3:4b abc\\n"\nexit 0\n' });
  try {
    const auth = (await authStatuses(true)).find((p) => p.id === 'ollama');
    assert.equal(auth?.signedIn, null);
    assert.match(auth?.note ?? '', /local models: qwen3:4b/);
    assert.equal((await authStatus('custom')).signedIn, null);
    assert.equal(getProvider('ollama')?.login, undefined);
    assert.equal(getProvider('custom')?.login, undefined);
  } finally {
    fake.restore();
  }
});

test('the app starts a sign-in, shows the URL and forwards the code', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-signin-'));
  mkdirSync(join(repo, '.crew'), { recursive: true });
  const fake = fakeBin({ claude: claudeScript });
  const ui = await createUiServer({ repo, port: 0 });
  try {
    const started = await fetch(ui.url + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    assert.equal(started.status, 202);

    // The drawer needs the URL the CLI printed.
    let login = { output: '', status: 'none' };
    for (let i = 0; i < 40 && !login.output.includes('https://example.test/auth'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      login = (await (await fetch(ui.url + '/api/login?provider=claude')).json()) as typeof login;
    }
    assert.match(login.output, /https:\/\/example\.test\/auth/);
    assert.equal(login.status, 'running');

    const sent = await fetch(ui.url + '/api/login/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', text: 'the-code' }),
    });
    assert.equal(sent.status, 202);

    let done = { status: 'running' as string, output: '' };
    for (let i = 0; i < 60 && done.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      done = (await (await fetch(ui.url + '/api/login?provider=claude')).json()) as typeof done;
    }
    assert.equal(done.status, 'done');
    assert.match(done.output, /got the-code/);
  } finally {
    fake.restore();
    await ui.close();
  }
});

test('a provider with no sign-in is refused before anything runs', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'crew-nologin-'));
  const ui = await createUiServer({ repo, port: 0 });
  try {
    const res = await fetch(ui.url + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'custom' }),
    });
    assert.equal(res.status, 400);
  } finally {
    await ui.close();
  }
});

test('ollama without a model is not ready, since its first run would download one', async () => {
  const fake = fakeBin({ ollama: '#!/bin/sh\n[ "$1" = list ] && echo "NAME ID SIZE MODIFIED"\nexit 0\n' });
  try {
    const auth = (await authStatuses(true)).find((p) => p.id === 'ollama');
    assert.equal(auth?.signedIn, false);
    assert.match(auth?.note ?? '', /no model yet/);
  } finally {
    fake.restore();
  }
});

test('Vibe counts as signed in once it saved a sign-in or has a key, and as unknown otherwise', () => {
  const home = mkdtempSync(join(tmpdir(), 'vibe-'));
  assert.equal(vibeProbe({ VIBE_HOME: home }).signedIn, null);
  writeFileSync(join(home, 'auth_mechanism.json'), '{"mechanism":"oidc"}');
  assert.equal(vibeProbe({ VIBE_HOME: home }).signedIn, true);
  assert.equal(vibeProbe({ VIBE_HOME: join(home, 'none'), MISTRAL_API_KEY: 'k' }).note, 'key from MISTRAL_API_KEY');
});
