import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../claude-roster.mjs', import.meta.url));

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-roster-test-'));
  const home = join(dir, 'home');
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/bin/sh
case "$1" in
  --version) echo 2.1.310 ;;
  auth)
    if [ "$2" = "login" ]; then
      echo "ARGS: $*"
      echo "PATH: $PATH"
      echo "https://claude.ai/oauth/authorize?test=1"
      IFS= read -r code
      echo "CODE: $code"
    else
      email="\${FAKE_EMAIL:-}"
      [ -n "$email" ] || email="$(basename "\${CLAUDE_CONFIG_DIR:-unknown}")@example.com"
      echo "{\\"loggedIn\\":true,\\"authMethod\\":\\"claude.ai\\",\\"email\\":\\"$email\\",\\"planTier\\":\\"pro\\",\\"subscriptionType\\":\\"pro\\"}"
    fi
    ;;
esac
exit 0
`, { mode: 0o755 });
  chmodSync(fake, 0o755);
  writeFileSync(join(claudeDir, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    lastOnboardingVersion: '2.1.310',
    projects: { '/tmp/trusted-project': { hasTrustDialogAccepted: true } },
  }));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    theme: 'dark',
    skipDangerousModePermissionPrompt: true,
  }));
  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_ROSTER_ROOT: join(dir, 'root'),
    CLAUDE_ROSTER_CLAUDE_BIN: fake,
    CLAUDE_ROSTER_WRAPPER: join(dir, 'no-wrapper'),
    NO_COLOR: '1',
    CLAUDE_ROSTER_LANG: 'en',
  };
  return { dir, env };
}

function run(args, env) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30000 });
}

function runSession(prompt, env) {
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, cwd: process.cwd() });
  return spawnSync(process.execPath, [cli, '__session-hook'], { env, input, encoding: 'utf8', timeout: 30000 });
}

test('usage refreshes an expired OAuth token and keeps the rotated token', async () => {
  const { dir, env } = makeEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const security = join(bin, 'security');
  writeFileSync(security, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
  const curl = join(bin, 'curl');
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
let dataFile = '';
const headers = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data') dataFile = String(args[i + 1]).replace(/^@/, '');
  if (args[i] === '-H' && String(args[i + 1]).startsWith('@')) {
    headers.push(fs.readFileSync(String(args[i + 1]).slice(1), 'utf8'));
  }
}
if (url.endsWith('/v1/oauth/token')) {
  const body = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  if (body.grant_type !== 'refresh_token' || !body.refresh_token) process.exit(2);
  process.stdout.write(JSON.stringify({
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    expires_in: 28800,
    refresh_token_expires_in: 86400,
    scope: 'user:profile user:inference',
  }));
} else if (url.endsWith('/api/oauth/usage')) {
  if (!headers.join('\\n').includes('Bearer new-access')) process.exit(3);
  process.stdout.write(JSON.stringify({
    five_hour: { utilization: 7, resets_at: '2026-11-30T12:00:00Z' },
    seven_day: { utilization: 11, resets_at: '2026-12-05T12:00:00Z' },
  }) + '\\n200');
} else {
  process.exit(4);
}
`, { mode: 0o755 });

  const previousPath = env.PATH || process.env.PATH || '';
  env.PATH = `${bin}:${previousPath}`;
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' });
    assert.equal(result.status, 0, result.stderr);
    const accountDir = join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a');
    writeFileSync(join(accountDir, '.claude-roster-oauth.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: 1,
        scopes: ['user:profile', 'user:inference'],
      },
    }));
    result = run(['usage', '--account', 'a', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const [item] = JSON.parse(result.stdout);
    assert.equal(item.ok, true);
    assert.equal(item.usage.five_hour, 7);
    assert.ok(Date.now() - item.usage.updated_at < 60_000);
    const saved = JSON.parse(readFileSync(join(accountDir, '.claude-roster-oauth.json'), 'utf8'));
    assert.equal(saved.claudeAiOauth.accessToken, 'new-access');
    assert.equal(saved.claudeAiOauth.refreshToken, 'new-refresh');
    assert.ok(saved.claudeAiOauth.expiresAt > Date.now());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-roster smoke', async t => {
  const { dir, env } = makeEnv();
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Signed in a — a@example\.com/);
    result = run(['login'], { ...env, FAKE_EMAIL: 'b@example.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8')), ['a', 'b']);

    result = run(['accounts'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1\s+a\s+Pro/);
    assert.match(result.stdout, /2\s+b\s+Pro/);

    result = run(['list'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /'list' was removed.*accounts/);

    result = run(['doctor', '--fix'], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Auto-repair/);
    assert.match(result.stdout, /hooks: ok/);
    const settings = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a', 'settings.json'), 'utf8'));
    assert.ok(settings.hooks?.Stop?.length);

    // Hooks must point at stable copies under the state root, not at the
    // package/npx location or process.execPath (those disappear on upgrade).
    const stopHook = settings.hooks.Stop[0].hooks[0];
    const runtimeHook = join(env.CLAUDE_ROSTER_ROOT, 'runtime', 'claude-roster-hook.mjs');
    const runtimeStatusline = join(env.CLAUDE_ROSTER_ROOT, 'runtime', 'claude-roster-statusline.mjs');
    if (process.platform === 'win32') {
      assert.deepEqual(stopHook.args, [runtimeHook]);
    } else {
      assert.equal(stopHook.command, runtimeHook);
      assert.deepEqual(stopHook.args, []);
    }
    assert.ok(existsSync(runtimeHook));
    assert.ok(existsSync(runtimeStatusline));
    if (process.platform !== 'win32') {
      assert.ok(statSync(runtimeHook).mode & 0o100, 'hook copy must be executable');
      assert.ok(statSync(runtimeStatusline).mode & 0o100, 'statusline copy must be executable');
    }
    assert.ok(String(settings.statusLine?.command || '').includes(runtimeStatusline));

    if (process.platform !== 'win32') {
      const eventDir = join(dir, 'events');
      const hookRun = spawnSync(runtimeHook, [], {
        input: JSON.stringify({ hook_event_name: 'Stop' }),
        env: { ...env, CLAUDE_ROSTER_EVENT_DIR: eventDir, CLAUDE_ROSTER_ACCOUNT_NAME: 'a' },
        encoding: 'utf8',
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      const events = readdirSync(eventDir);
      assert.equal(events.length, 1);
      assert.equal(JSON.parse(readFileSync(join(eventDir, events[0]), 'utf8'))._claude_roster_account, 'a');

      // Background sessions belong to the Claude Code daemon, not to a roster
      // supervisor; their limit events must not be forwarded.
      const bgDir = join(dir, 'events-bg');
      const bgRun = spawnSync(runtimeHook, [], {
        input: JSON.stringify({ hook_event_name: 'StopFailure', matcher: 'rate_limit' }),
        env: { ...env, CLAUDE_ROSTER_EVENT_DIR: bgDir, CLAUDE_CODE_SESSION_KIND: 'bg' },
        encoding: 'utf8',
      });
      assert.equal(bgRun.status, 0, bgRun.stderr);
      assert.ok(!existsSync(bgDir) || readdirSync(bgDir).length === 0);

      const slDir = join(dir, 'events-statusline-bg');
      const slRun = spawnSync(runtimeStatusline, [], {
        input: JSON.stringify({
          session_id: 's1',
          rate_limits: {
            five_hour: { used_percentage: 100, resets_at: '2026-12-02T09:30:00Z' },
            seven_day: { used_percentage: 33, resets_at: '2026-12-06T12:00:00Z' },
          },
        }),
        env: { ...env, CLAUDE_ROSTER_EVENT_DIR: slDir, CLAUDE_ROSTER_ACCOUNT_NAME: 'a', CLAUDE_CODE_SESSION_KIND: 'bg' },
        encoding: 'utf8',
      });
      assert.equal(slRun.status, 0, slRun.stderr);
      assert.ok(!existsSync(join(slDir, 'event-usage.json')));
    }

    // The account name is the email prefix; re-login by name works.
    result = run(['login', 'a'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.args?.includes('__session-hook'));
    assert.ok(String(settings.statusLine?.command || '').includes('claude-roster-statusline.mjs'));
    for (const file of ['roster.md', 'roster-status.md', 'roster-dashboard.md', 'roster-stats.md', 'roster-doctor.md', 'roster-fix.md', 'roster-accounts.md', 'roster-login.md', 'roster-switch.md']) {
      assert.ok(existsSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a', 'commands', file)), file);
    }

    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    result = run(['prepare', project], env);
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a', '.claude.json'), 'utf8'));
    assert.equal(config.projects[project].hasTrustDialogAccepted, true);
    assert.equal(config.projects['/tmp/trusted-project'].hasTrustDialogAccepted, true);

    result = run(['limits'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /a/);
    assert.match(result.stdout, /Pro/);

    result = run(['dashboard', '--once', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const dashboard = JSON.parse(result.stdout);
    assert.equal(dashboard.accounts.length, 2);
    assert.equal(dashboard.accounts[0].plan, 'Pro');

    result = run(['dashboard', '--once'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /claude-roster dashboard/);
    assert.match(result.stdout, /1\s+a\s+Pro/);

    const transcriptDir = join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a', 'projects', '-tmp-project');
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, 'session.jsonl'), [
      '{"type":"assistant","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":5000,"cache_creation_input_tokens":300}}}',
      '{"type":"user","message":{"role":"user"}}',
      '{"type":"assistant","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":500,"output_tokens":100,"cache_read_input_tokens":2000,"cache_creation_input_tokens":0}}}',
    ].join('\n'));
    result = run(['stats', '--days', '1', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const stats = JSON.parse(result.stdout);
    const accountA = stats.accounts.find(account => account.name === 'a');
    assert.ok(accountA);
    assert.equal(accountA.messages, 2);
    assert.equal(accountA.input, 1500);
    assert.equal(accountA.output, 300);
    assert.equal(accountA.cache_read, 7000);

    result = runSession('/roster status', env);
    assert.equal(result.status, 0, result.stderr);
    const poolStatus = JSON.parse(result.stdout);
    assert.equal(poolStatus.decision, 'block');
    assert.equal(poolStatus.hookSpecificOutput.suppressOriginalPrompt, true);
    assert.match(poolStatus.reason, /a/);
    assert.match(poolStatus.reason, /Pro/);

    result = runSession('/roster status', { ...env, CLAUDE_CODE_ENTRYPOINT: 'cli', NO_COLOR: '' });
    assert.equal(result.status, 0, result.stderr);
    const coloredStatus = JSON.parse(result.stdout);
    assert.match(coloredStatus.reason, /claude-roster/);
    assert.match(coloredStatus.reason, /\x1b\[\d+;?\d*m/);

    result = runSession('/roster-dashboard', env);
    assert.equal(result.status, 0, result.stderr);
    const poolDashboard = JSON.parse(result.stdout);
    assert.equal(poolDashboard.decision, 'block');
    assert.match(poolDashboard.reason, /claude-roster dashboard/);

    result = runSession('/roster accounts', env);
    assert.equal(result.status, 0, result.stderr);
    const poolList = JSON.parse(result.stdout);
    assert.equal(poolList.decision, 'block');
    assert.match(poolList.reason, /1\s+a\s+Pro/);

    // Login must bypass a wrapper that could force its own browser/profile.
    const wrapperLog = join(dir, 'wrapper.log');
    const wrapper = join(dir, 'wrapper.sh');
    writeFileSync(wrapper, `#!/bin/sh
echo called >> "$WRAPPER_LOG"
exec "$CLAUDE_ROSTER_CLAUDE_BIN" "$@"
`, { mode: 0o755 });
    env.CLAUDE_ROSTER_WRAPPER = wrapper;
    env.WRAPPER_LOG = wrapperLog;

    result = runSession('/roster login a', env);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(wrapperLog), 'login must not go through the session wrapper');
    const poolLogin = JSON.parse(result.stdout);
    assert.equal(poolLogin.decision, 'block');
    assert.match(poolLogin.reason, /Login started for a/);
    assert.match(poolLogin.reason, /https:\/\/claude\.ai\/oauth\/authorize/);
    const loginLog = readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'logs', 'login-a.log'), 'utf8');
    assert.match(loginLog, /auth login --email a@example\.com/);
    assert.match(loginLog, /no-browser-bin/);

    result = runSession('/roster login code a abc#def', env);
    assert.equal(result.status, 0, result.stderr);
    const codeResult = JSON.parse(result.stdout);
    assert.equal(codeResult.decision, 'block');
    assert.match(codeResult.reason, /Code submitted for a/);
    let afterCode = '';
    for (let i = 0; i < 30; i++) {
      afterCode = readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'logs', 'login-a.log'), 'utf8');
      if (afterCode.includes('CODE: abc#def')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(afterCode, /CODE: abc#def/);

    result = runSession('/roster status', env);
    assert.equal(result.status, 0, result.stderr);
    const aliasStatus = JSON.parse(result.stdout);
    assert.equal(aliasStatus.decision, 'block');
    assert.match(aliasStatus.reason, /claude-roster/);

    // Bare /roster is the compact overview, not a wall of help text.
    result = runSession('/roster', env);
    assert.equal(result.status, 0, result.stderr);
    const bareStatus = JSON.parse(result.stdout);
    assert.equal(bareStatus.decision, 'block');
    assert.match(bareStatus.reason, /a/);
    assert.doesNotMatch(bareStatus.reason, /in-session commands|help --all/);

    result = runSession('/roster help', env);
    assert.equal(result.status, 0, result.stderr);
    const shortHelp = JSON.parse(result.stdout);
    assert.match(shortHelp.reason, /\/roster switch/);
    assert.match(shortHelp.reason, /help --all/);
    assert.doesNotMatch(shortHelp.reason, /\/roster dashboard/);

    result = runSession('/roster help --all', env);
    assert.equal(result.status, 0, result.stderr);
    const fullHelp = JSON.parse(result.stdout);
    assert.match(fullHelp.reason, /\/roster dashboard/);

    // The old /pool namespace now belongs to other tools: pass it through.
    result = runSession('/pool status', env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');

    const freeConfig = join(dir, 'free-config');
    result = run(['session', 'install', '--config', freeConfig], env);
    assert.equal(result.status, 0, result.stderr);
    const freeSettings = JSON.parse(readFileSync(join(freeConfig, 'settings.json'), 'utf8'));
    assert.ok(freeSettings.hooks?.UserPromptSubmit?.length);
    assert.ok(existsSync(join(freeConfig, 'commands', 'roster.md')));
    assert.ok(!existsSync(join(freeConfig, 'commands', 'pool.md')));
    result = run(['session', 'remove', '--config', freeConfig], env);
    assert.equal(result.status, 0, result.stderr);
    const removedSettings = JSON.parse(readFileSync(join(freeConfig, 'settings.json'), 'utf8'));
    assert.ok(!removedSettings.hooks?.UserPromptSubmit?.length);
    assert.ok(!existsSync(join(freeConfig, 'commands', 'roster.md')));

    result = runSession('please explain this file', env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('login names accounts after the email prefix', async () => {
  const { dir, env } = makeEnv();
  try {
    let result = run(['accounts'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No accounts yet/);
    assert.match(result.stdout, /claude-roster login/);

    result = run(['login'], { ...env, FAKE_EMAIL: 'work@example.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Signed in work — work@example\.com/);

    // Same prefix from a different address gets a suffix instead of overwriting.
    result = run(['login'], { ...env, FAKE_EMAIL: 'work@other.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Signed in work-2 — work@other\.com/);
    assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8')), ['work', 'work-2']);

    result = run(['accounts'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1\s+work\s+Pro/);
    assert.match(result.stdout, /2\s+work-2\s+Pro/);

    result = run(['setup', 'x'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /'setup' was removed.*login/);
    result = run(['add', 'x'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /'add' was removed.*login/);

    result = run(['accounts', '--brief'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1\. work —/);
    assert.match(result.stdout, /2\. work-2 —/);

    // Progressive disclosure: the default help is the short path; advanced
    // commands live behind `help --all`.
    result = run(['--help'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /named after the email prefix/);
    assert.match(result.stdout, /not a limit bypass/);
    assert.match(result.stdout, /help --all/);
    assert.doesNotMatch(result.stdout, /Diagnostics|dashboard \[--once\]|--from|add work|=primary/);

    result = run(['help', '--all'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Diagnostics/);
    assert.match(result.stdout, /sessions \[--json\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
