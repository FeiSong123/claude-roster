import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../claude-roster.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../claude-roster-hook.mjs', import.meta.url));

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
      mkdir -p "$CLAUDE_CONFIG_DIR"
      cred='{"claudeAiOauth":{"accessToken":"login-access","refreshToken":"login-refresh","expiresAt":4102444800000,"scopes":["user:profile","user:inference"]}}'
      if [ "\${FAKE_NO_CRED:-}" = "1" ]; then
        exit 0
      elif [ "\${FAKE_CRED:-file}" = "keychain" ]; then
        hash=$(node -e 'const c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(process.env.CLAUDE_CONFIG_DIR).digest("hex").slice(0,8))')
        hex=$(printf '%s' "$cred" | od -An -v -tx1 | tr -d ' \n')
        printf 'add-generic-password -U -s "Claude Code-%s" -a user -X %s\n' "$hash" "$hex" | security -i
      else
        printf '%s' "$cred" > "$CLAUDE_CONFIG_DIR/.credentials.json"
      fi
    else
      email="\${FAKE_EMAIL:-}"
      [ -n "$email" ] || email="$(basename "\${CLAUDE_CONFIG_DIR:-unknown}")@example.com"
      if [ "\${FAKE_AUTH_FAIL:-}" = "1" ]; then echo '{"loggedIn":false}'; else echo "{\\"loggedIn\\":true,\\"authMethod\\":\\"claude.ai\\",\\"email\\":\\"$email\\",\\"planTier\\":\\"pro\\",\\"subscriptionType\\":\\"pro\\"}"; fi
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
  const curl = join(dir, 'curl');
  writeFileSync(curl, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  chmodSync(curl, 0o755);
  const keychainDir = join(dir, 'keychain');
  mkdirSync(keychainDir, { recursive: true });
  const security = join(dir, 'security');
  writeFileSync(security, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cmd = args[0];
const at = name => { const i = args.indexOf(name); return i === -1 ? '' : args[i + 1]; };
if (cmd === '-i') {
  let script = fs.readFileSync(0, 'utf8');
  // macOS splits -i input at ~4096 bytes and runs the truncated first chunk.
  const tooLong = Buffer.byteLength(script, 'utf8') > 4096;
  if (tooLong) script = script.slice(0, 4096);
  const serviceMatch = /(?:^|\\s)-s\\s+"([^"]*)"/.exec(script);
  const hexMatch = /(?:^|\\s)-X\\s+([0-9a-fA-F]+)/.exec(script);
  if (serviceMatch && hexMatch) {
    const svc = serviceMatch[1];
    const target = path.join(process.env.FAKE_KEYCHAIN_DIR, Buffer.from(svc).toString('hex') + '.json');
    fs.mkdirSync(process.env.FAKE_KEYCHAIN_DIR, { recursive: true });
    fs.writeFileSync(target, Buffer.from(hexMatch[1], 'hex'));
    process.exit(tooLong ? 1 : 0);
  }
  process.exit(1);
}
const service = at('-s');
const file = service ? path.join(process.env.FAKE_KEYCHAIN_DIR, Buffer.from(service).toString('hex') + '.json') : '';
if (cmd === 'find-generic-password') {
  if (!file || !fs.existsSync(file)) process.exit(44);
  process.stdout.write(fs.readFileSync(file));
  process.exit(0);
}
if (cmd === 'add-generic-password') {
  let data = '';
  if (args.includes('-X')) data = Buffer.from(at('-X'), 'hex').toString('utf8');
  else if (args.includes('-w')) {
    const i = args.indexOf('-w');
    data = args[i + 1] && !String(args[i + 1]).startsWith('-') ? args[i + 1] : fs.readFileSync(0, 'utf8').split('\\n')[0];
    // macOS reads -w prompts through a 128-byte buffer; mirror that so a
    // regression back to -w fails the tests instead of corrupting Keychain.
    if (Buffer.byteLength(data, 'utf8') > 128) data = Buffer.from(data, 'utf8').subarray(0, 128).toString('utf8');
  }
  fs.mkdirSync(process.env.FAKE_KEYCHAIN_DIR, { recursive: true });
  fs.writeFileSync(file, data);
  process.exit(0);
}
if (cmd === 'delete-generic-password') {
  try { fs.unlinkSync(file); } catch { /* absent */ }
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  chmodSync(security, 0o755);
  const cleanBase = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_ROSTER_') && k !== 'CLAUDE_CONFIG_DIR')
  );
  const env = {
    ...cleanBase,
    HOME: home,
    PATH: `${dir}:${process.env.PATH || ''}`,
    FAKE_KEYCHAIN_DIR: keychainDir,
    CLAUDE_ROSTER_ROOT: join(dir, 'root'),
    CLAUDE_ROSTER_CLAUDE_BIN: fake,
    CLAUDE_ROSTER_WRAPPER: join(dir, 'no-wrapper'),
    NO_COLOR: '1',
    CLAUDE_ROSTER_LANG: 'en',
  };
  return { dir, env };
}

function run(args, env) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 90000 });
}

function runSession(prompt, env) {
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, cwd: process.cwd() });
  return spawnSync(process.execPath, [cli, '__session-hook'], { env, input, encoding: 'utf8', timeout: 90000 });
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
    const oldOAuth = {
      claudeAiOauth: {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: 1,
        scopes: ['user:profile', 'user:inference'],
      },
    };
    writeFileSync(join(accountDir, '.claude-roster-oauth.json'), JSON.stringify(oldOAuth));
    writeFileSync(join(accountDir, '.credentials.json'), JSON.stringify(oldOAuth));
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

    // Simulate a 0.1.8 install whose hook still points at the source/npx path.
    const settingsPath = join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a', 'settings.json');
    const seeded = JSON.parse(readFileSync(settingsPath, 'utf8'));
    seeded.hooks.Stop = [{ hooks: [{ type: 'command', command: cli.replace(/claude-roster\.mjs$/, 'claude-roster-hook.mjs'), args: [], timeout: 99 }] }];
    writeFileSync(settingsPath, JSON.stringify(seeded));

    result = run(['doctor', '--fix'], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Auto-repair/);
    assert.match(result.stdout, /hooks: ok/);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.hooks?.Stop?.length);
    assert.equal(settings.hooks.Stop[0].hooks[0].timeout, 10);
    assert.equal(settings.hooks.Notification[0].matcher, undefined);
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].timeout, 45);

    // Hooks must point at stable wrappers under the state root, not at the
    // package/npx location. The wrapper pins the absolute Node path so it also
    // works when `node` is not on PATH (servers, minimal containers).
    const stopHook = settings.hooks.Stop[0].hooks[0];
    const suffix = process.platform === 'win32' ? '.mjs' : '.sh';
    const runtimeHook = join(env.CLAUDE_ROSTER_ROOT, 'runtime', `claude-roster-hook${suffix}`);
    const runtimeStatusline = join(env.CLAUDE_ROSTER_ROOT, 'runtime', `claude-roster-statusline${suffix}`);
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
      // Run with no node on PATH: the wrapper must pin the absolute interpreter,
      // otherwise hooks silently do nothing on servers and failover never fires.
      const hookRun = spawnSync(runtimeHook, [], {
        input: JSON.stringify({ hook_event_name: 'Stop' }),
        env: { ...env, PATH: '/nonexistent', CLAUDE_ROSTER_EVENT_DIR: eventDir, CLAUDE_ROSTER_ACCOUNT_NAME: 'a' },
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
    assert.ok(String(settings.statusLine?.command || '').includes('claude-roster-statusline'));
    for (const file of ['roster.md', 'roster-status.md', 'roster-dashboard.md', 'roster-stats.md', 'roster-doctor.md', 'roster-proxy.md', 'roster-fix.md', 'roster-accounts.md', 'roster-login.md', 'roster-switch.md']) {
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
    assert.ok(existsSync(join(freeConfig, 'commands', 'roster-proxy.md')));
    assert.ok(!existsSync(join(freeConfig, 'commands', 'pool.md')));
    result = run(['session', 'remove', '--config', freeConfig], env);
    assert.equal(result.status, 0, result.stderr);
    const removedSettings = JSON.parse(readFileSync(join(freeConfig, 'settings.json'), 'utf8'));
    assert.ok(!removedSettings.hooks?.UserPromptSubmit?.length);
    assert.ok(!existsSync(join(freeConfig, 'commands', 'roster.md')));
    assert.ok(!existsSync(join(freeConfig, 'commands', 'roster-proxy.md')));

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

    // Logging in again with an email that already exists updates that account
    // instead of adding a third, indistinguishable row.
    result = run(['login'], { ...env, FAKE_EMAIL: 'work@example.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated work — work@example\.com/);
    assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8')), ['work', 'work-2']);

    result = run(['--version'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^claude-roster \d+\.\d+\.\d+/);

    // --help on a subcommand must not start OAuth or create an account.
    const beforeHelp = readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8');
    result = run(['login', '--help'], { ...env, FAKE_EMAIL: 'nope@example.com' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: claude-roster login/);
    assert.equal(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8'), beforeHelp);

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

function makeFailoverEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-roster-failover-'));
  const home = join(dir, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const fakeJs = join(dir, 'fake-claude.mjs');
  writeFileSync(fakeJs, `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.310'); process.exit(0); }
if (args[0] === 'auth') {
  const name = process.env.CLAUDE_ROSTER_ACCOUNT_NAME || (process.env.CLAUDE_CONFIG_DIR || '').split(/[\\\\/]/).pop() || '?';
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: name + '@example.com', planTier: 'pro', subscriptionType: 'pro' }));
  process.exit(0);
}
const account = process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '?';
if (process.env.FAKE_ENV_DUMP) {
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS'];
  writeFileSync(process.env.FAKE_ENV_DUMP, JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k] ?? null]))));
}
appendFileSync(process.env.FAKE_LOG, 'ACCOUNT=' + account + ' PROXY=' + JSON.stringify(process.env.HTTPS_PROXY || '') + ' ARGS=' + JSON.stringify(args) + ' NOTICE=' + JSON.stringify(process.env.CLAUDE_ROSTER_RESUME_MESSAGE || '') + '\\n');
const eventDir = process.env.CLAUDE_ROSTER_EVENT_DIR;
const write = (object, name) => {
  mkdirSync(eventDir, { recursive: true });
  writeFileSync(join(eventDir, name), JSON.stringify(object));
};
if (account !== 'a') process.exit(0);
if (process.env.FAKE_MODE === 'intruder') {
  write({ hook_event_name: 'SessionStart', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ hook_event_name: 'StopFailure', error: 'rate_limit', session_id: 'sess-other',
      transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-2-intruder.json');
    process.exit(0);
  }, 1200);
} else if (process.env.FAKE_MODE === 'clear') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'sess-b', _claude_roster_account: 'a' }, 'event-2-clear.json');
    write({ hook_event_name: 'StopFailure', error: 'rate_limit', session_id: 'sess-b',
      transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-3-failure.json');
    process.exit(0);
  }, 1200);
} else if (process.env.FAKE_MODE === 'usage-limit') {
  // The 5h window is exhausted while Claude Code waits for the reset. It emits
  // no Stop/StopFailure, only statusline usage data; the supervisor must still
  // move the conversation to another account.
  write({ hook_event_name: 'SessionStart', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ kind: 'usage', five_hour: 100, seven_day: 20,
      five_hour_reset_at: Math.floor(Date.now() / 1000) + 600,
      seven_day_reset_at: Math.floor(Date.now() / 1000) + 86400,
      session_id: 'sess-a', transcript_path: process.env.FAKE_TRANSCRIPT, account: 'a' }, 'event-usage.json');
  }, 800);
  setTimeout(() => process.exit(1), 60000);
} else if (process.env.FAKE_MODE === 'resume-rebind') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ hook_event_name: 'SessionStart', source: 'resume', session_id: 'sess-resumed',
      transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-2-resume.json');
    write({ hook_event_name: 'StopFailure', error: 'rate_limit', session_id: 'sess-resumed',
      transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-3-failure.json');
    process.exit(0);
  }, 600);
} else if (process.env.FAKE_MODE === 'soft-stop-minimal') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ kind: 'usage', five_hour: 92, seven_day: 20,
      five_hour_reset_at: Math.floor(Date.now() / 1000) + 1800,
      seven_day_reset_at: Math.floor(Date.now() / 1000) + 86400,
      session_id: 'sess-a', transcript_path: process.env.FAKE_TRANSCRIPT, account: 'a' }, 'event-usage.json');
    // Omit background_tasks and session_crons (as many Claude Code versions do).
    write({ hook_event_name: 'Stop', session_id: 'sess-a',
      transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-2-stop.json');
  }, 600);
  setTimeout(() => process.exit(1), 60000);
} else if (process.env.FAKE_MODE === 'permission-quota-notice') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ hook_event_name: 'Notification', notification_type: 'permission_prompt',
      title: 'Permission required', message: 'Allow running quota check script?',
      session_id: 'sess-a', transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-2-notice.json');
  }, 400);
  setTimeout(() => process.exit(0), 1200);
} else if (process.env.FAKE_MODE === 'usage-then-stop') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a', _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    write({ kind: 'usage', five_hour: 100, seven_day: 20,
      five_hour_reset_at: Math.floor(Date.now() / 1000) + 1800,
      seven_day_reset_at: Math.floor(Date.now() / 1000) + 86400,
      session_id: 'sess-a', transcript_path: process.env.FAKE_TRANSCRIPT, account: 'a' }, 'event-usage.json');
    // A trailing Stop during the kill grace period must NOT overwrite the hard limit.
    write({ hook_event_name: 'Stop', session_id: 'sess-a',
      transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-2-stop.json');
  }, 600);
  setTimeout(() => process.exit(1), 60000);
} else if (process.env.FAKE_MODE === 'pty-limit') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a',
    transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    process.stdout.write("\\x1b[33mYou've hit your 5-hour limit\\x1b[0m · resets 2:20am\\n");
  }, 400);
  setTimeout(() => process.exit(1), 60000);
} else if (process.env.FAKE_MODE === 'pty-streaming-prose') {
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a',
    transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    process.stdout.write("Checking dialog string: You've hit your 5-hour limit · resets 2:20am\\n");
    process.stdout.write("Continuing normal code explanation: " + "x".repeat(700) + "\\n");
  }, 300);
  setTimeout(() => process.exit(0), 1200);
} else if (process.env.FAKE_MODE === 'billing-transcript') {
  // Headless -p run on a billing-past-due subscription: Claude Code writes a
  // synthetic API-error assistant entry and exits 1 without any StopFailure.
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a',
    transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    appendFileSync(process.env.FAKE_TRANSCRIPT, '\\n' + JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true,
      apiErrorStatus: 403, error: 'oauth_not_allowed_for_organization',
      message: { role: 'assistant', content: [{ type: 'text',
        text: 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"Your subscription payment is past due. Update it at https://claude.ai/settings/billing"}}' }] },
    }) + '\\n');
    process.exit(1);
  }, 600);
} else if (process.env.FAKE_MODE === 'suspended-transcript') {
  // Headless -p run on a disabled account: synthetic API-error entry, no StopFailure.
  write({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a',
    transcript_path: process.env.FAKE_TRANSCRIPT, _claude_roster_account: 'a' }, 'event-1-start.json');
  setTimeout(() => {
    appendFileSync(process.env.FAKE_TRANSCRIPT, '\\n' + JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true,
      apiErrorStatus: 403, error: 'account_suspended',
      message: { role: 'assistant', content: [{ type: 'text',
        text: 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"This account has been suspended."}}' }] },
    }) + '\\n');
    process.exit(1);
  }, 600);
} else if (process.env.FAKE_MODE === 'noop') {
  process.exit(0);
} else {
  write({ hook_event_name: 'StopFailure', error: 'rate_limit', session_id: 'sess-a',
    transcript_path: process.env.FAKE_TRANSCRIPT, cwd: process.cwd(), _claude_roster_account: 'a' }, 'event-3-failure.json');
  setTimeout(() => process.exit(1), 3000);
}
`, { mode: 0o600 });
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, { mode: 0o755 });
  chmodSync(fake, 0o755);
  const transcript = join(dir, 'session.jsonl');
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'previous request' }] }, sessionId: 'sess-a', cwd: dir }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant' } }),
  ].join('\n'));
  const root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(['a', 'b']));
  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_ROSTER_ROOT: root,
    CLAUDE_ROSTER_CLAUDE_BIN: fake,
    CLAUDE_ROSTER_WRAPPER: join(dir, 'no-wrapper'),
    CLAUDE_ROSTER_LANG: 'en',
    CLAUDE_ROSTER_HUD: 'off',
    NO_COLOR: '1',
    FAKE_LOG: join(dir, 'invocations.log'),
    FAKE_TRANSCRIPT: transcript,
    CLAUDE_ROSTER_AUTO_CONTINUE: '0',
  };
  return { dir, env, transcript, fake };
}

test('failover resumes the transcript and replays run-shaping flags', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const addDir = join(dir, 'extra');
    const addDir2 = join(dir, 'extra2');
    mkdirSync(addDir);
    mkdirSync(addDir2);
    const result = run(['run', '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions',
      '--restricted', '--effort', 'max', '--agent', 'reviewer', '--setting-sources', 'user,project',
      '--model', 'sonnet', '--add-dir', addDir, addDir2, '--allowedTools', 'Bash', 'Edit', '--', 'do the thing'], {
      ...env,
      FAKE_MODE: 'failover',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines.some(line => line.startsWith('ACCOUNT=a ')), lines.join('\n'));
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected account b to start; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    assert.match(bLine, /--permission-mode","bypassPermissions/);
    assert.match(bLine, /--dangerously-skip-permissions/);
    assert.match(bLine, /--model","sonnet/);
    assert.match(bLine, /--restricted/);
    assert.match(bLine, /--effort","max/);
    assert.match(bLine, /--agent","reviewer/);
    assert.match(bLine, /--setting-sources","user,project/);
    assert.ok(bLine.includes(addDir) && bLine.includes(addDir2), bLine);
    assert.match(bLine, /--allowedTools","Bash","Edit/);
    assert.doesNotMatch(bLine, /do the thing/);
    assert.doesNotMatch(bLine, /--continue/);
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(Number(state.accounts.a.cooldown_until) > Date.now());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an exhausted usage window fails over without a Stop hook', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], { ...env, FAKE_MODE: 'usage-limit', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines.some(line => line.startsWith('ACCOUNT=a ')), lines.join('\n'));
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected account b to start; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(Number(state.accounts.a.cooldown_until) > Date.now());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('events from another session id cannot pause the supervised session', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], { ...env, FAKE_MODE: 'intruder', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, `no failover expected:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith('ACCOUNT=a '));
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(!state.accounts?.a?.cooldown_until, 'intruder event must not cool down the account');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('login migrates the credential from the temporary profile to the account', () => {
  if (process.platform !== 'darwin') return;
  const { dir, env } = makeEnv();
  try {
    const result = run(['login'], { ...env, FAKE_EMAIL: 'k@example.com', FAKE_CRED: 'keychain' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Signed in k — k@example\.com/);
    const keychainDir = env.FAKE_KEYCHAIN_DIR;
    const files = readdirSync(keychainDir).filter(file => file.endsWith('.json'));
    // One item for each supported service name, both belonging to the final
    // account path; the temporary profile's item must be gone.
    assert.equal(files.length, 2, `expected both final-account keychain items; got ${files.join(', ')}`);
    const services = files.map(file => Buffer.from(file.replace(/\.json$/, ''), 'hex').toString());
    assert.ok(services.every(service => /^Claude Code-credentials-/.test(service) || /^Claude Code-[0-9a-f]{8}$/.test(service)), services.join(', '));
    assert.equal(new Set(services.map(service => service.split('-').pop())).size, 1, services.join(', '));
    for (const file of files) {
      const stored = JSON.parse(readFileSync(join(keychainDir, file), 'utf8'));
      assert.equal(stored.claudeAiOauth.accessToken, 'login-access');
    }
    const fallback = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'k', '.claude-roster-oauth.json'), 'utf8'));
    assert.equal(fallback.claudeAiOauth.refreshToken, 'login-refresh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('login keeps the temporary profile when the credential cannot be read', () => {
  const { dir, env } = makeEnv();
  try {
    // Point the Keychain reads at an empty store and suppress the file store.
    const emptyBin = join(dir, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const failing = join(emptyBin, 'security');
    writeFileSync(failing, '#!/bin/sh\nexit 44\n', { mode: 0o755 });
    chmodSync(failing, 0o755);
    const result = run(['login'], {
      ...env,
      FAKE_EMAIL: 'x@example.com',
      FAKE_NO_CRED: '1',
      PATH: `${emptyBin}:${join(dir, 'bin')}:${env.PATH || ''}`,
    });
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /could not read the new credential/i);
    assert.ok(!existsSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json')));
    const pending = readdirSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts')).filter(name => name.startsWith('.login-'));
    assert.equal(pending.length, 1, 'the temporary profile must survive for a retry');
    const record = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'pending-login.json'), 'utf8'));
    assert.equal(record.pending, pending[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare never overwrites an unparseable .claude.json', () => {
  const { dir, env } = makeEnv();
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'c@example.com' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const configPath = join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'c', '.claude.json');
    const corrupt = '{"oauthAccount":{"emailAddress":"c@example.com"},"projects":{';
    writeFileSync(configPath, corrupt);
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    result = run(['prepare', project], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(configPath, 'utf8'), corrupt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/clear rebinds the supervised session id and still fails over', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], { ...env, FAKE_MODE: 'clear', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected failover after /clear; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(Number(state.accounts.a.cooldown_until) > Date.now());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('login recovers a stranded pending credential instead of starting OAuth again', () => {
  const { dir, env } = makeEnv();
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'x@example.com', FAKE_NO_CRED: '1' });
    assert.equal(result.status, 1, result.stderr + result.stdout);
    const pending = readdirSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts')).find(name => name.startsWith('.login-'));
    assert.ok(pending);
    writeFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', pending, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'recovered-access',
        refreshToken: 'recovered-refresh',
        expiresAt: Date.now() + 3600_000,
        scopes: ['user:profile', 'user:inference'],
      },
    }));
    result = run(['login'], { ...env, FAKE_EMAIL: 'x@example.com' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Recovered the previous unfinished login/);
    assert.match(result.stdout, /Signed in x — x@example\.com/);
    assert.doesNotMatch(result.stdout, /ARGS: auth login/);
    assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8')), ['x']);
    assert.ok(!existsSync(join(env.CLAUDE_ROSTER_ROOT, 'pending-login.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('credential refresh preserves MCP/plugin keys from the primary Keychain item', { skip: process.platform !== 'darwin' }, () => {
  const { dir, env } = makeEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const curl = join(bin, 'curl');
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
let dataFile = '';
const headers = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data') dataFile = String(args[i + 1]).replace(/^@/, '');
  if (args[i] === '-H' && String(args[i + 1]).startsWith('@')) headers.push(fs.readFileSync(String(args[i + 1]).slice(1), 'utf8'));
}
if (url.endsWith('/v1/oauth/token')) {
  const body = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  if (body.refresh_token !== 'legacy-refresh') process.exit(2);
  process.stdout.write(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 28800, refresh_token_expires_in: 86400, scope: 'user:profile user:inference' }));
} else if (url.endsWith('/api/oauth/usage')) {
  if (!headers.join('\\n').includes('Bearer new-access')) process.exit(3);
  process.stdout.write(JSON.stringify({ five_hour: { utilization: 5 }, seven_day: { utilization: 6 } }) + '\\n200');
} else process.exit(4);
`, { mode: 0o755 });
  try {
    env.PATH = `${bin}:${env.PATH}`;
    let result = run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const accountDir = join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a');
    rmSync(join(accountDir, '.credentials.json'), { force: true });
    rmSync(join(accountDir, '.claude-roster-oauth.json'), { force: true });
    const hash = createHash('sha256').update(accountDir).digest('hex').slice(0, 8);
    const writeStore = (service, value) => writeFileSync(join(env.FAKE_KEYCHAIN_DIR, Buffer.from(service).toString('hex') + '.json'), JSON.stringify(value));
    const primary = { claudeAiOauth: { accessToken: 'old-primary', refreshToken: 'primary-refresh', expiresAt: 1 }, mcpOAuth: { server: 'x', blob: 'a'.repeat(2500) }, keychainOverflow: { secret: 'y' } };
    const legacy = { claudeAiOauth: { accessToken: 'old-legacy', refreshToken: 'legacy-refresh', expiresAt: 2 } };
    writeStore(`Claude Code-${hash}`, primary);
    writeStore(`Claude Code-credentials-${hash}`, legacy);

    result = run(['usage', '--account', 'a', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    for (const service of [`Claude Code-${hash}`, `Claude Code-credentials-${hash}`]) {
      const stored = JSON.parse(readFileSync(join(env.FAKE_KEYCHAIN_DIR, Buffer.from(service).toString('hex') + '.json'), 'utf8'));
      assert.equal(stored.claudeAiOauth.accessToken, 'new-access', service);
      assert.equal(stored.mcpOAuth.server, 'x', service);
      assert.equal(stored.mcpOAuth.blob.length, 2500, service);
      assert.equal(stored.keychainOverflow.secret, 'y', service);
    }
    const fallback = JSON.parse(readFileSync(join(accountDir, '.claude-roster-oauth.json'), 'utf8'));
    assert.deepEqual(Object.keys(fallback), ['claudeAiOauth']);
    assert.equal(fallback.claudeAiOauth.accessToken, 'new-access');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single-value --plugin-dir does not capture the positional prompt', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const pluginDir = join(dir, 'plugin');
    mkdirSync(pluginDir);
    const result = run(['run', '--plugin-dir', pluginDir, 'do the thing'], {
      ...env, FAKE_MODE: 'failover', CLAUDE_ROSTER_CLAUDE_BIN: fake,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, lines.join('\n'));
    assert.ok(bLine.includes(pluginDir), bLine);
    assert.doesNotMatch(bLine, /do the thing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovery keeps the pending profile when auth status is unavailable', () => {
  const { dir, env } = makeEnv();
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'x@example.com', FAKE_NO_CRED: '1' });
    assert.equal(result.status, 1, result.stderr + result.stdout);
    const pending = readdirSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts')).find(name => name.startsWith('.login-'));
    assert.ok(pending);
    writeFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', pending, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'pending-access',
        refreshToken: 'pending-refresh',
        expiresAt: Date.now() + 3600_000,
        scopes: ['user:profile', 'user:inference'],
      },
    }));
    result = run(['login'], { ...env, FAKE_EMAIL: 'x@example.com', FAKE_AUTH_FAIL: '1' });
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.ok(existsSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', pending)), 'the stranded profile must survive');
    const record = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'pending-login.json'), 'utf8'));
    assert.equal(record.pending, pending);
    assert.ok(!existsSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePiEnv() {
  const { dir, env } = makeEnv();
  const root = env.CLAUDE_ROSTER_ROOT;
  mkdirSync(join(root, 'accounts'), { recursive: true });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(['a', 'b']));
  for (const name of ['a', 'b']) {
    const accountDir = join(root, 'accounts', name);
    mkdirSync(accountDir, { recursive: true });
    writeFileSync(join(accountDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: `tok-${name}`,
        refreshToken: `refresh-${name}`,
        expiresAt: Date.now() + 3600_000,
        scopes: ['user:profile', 'user:inference'],
      },
    }));
  }
  const fakeJs = join(dir, 'fake-pi.mjs');
  writeFileSync(fakeJs, `import { appendFileSync } from 'node:fs';
const account = process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '?';
appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({
  account, token: process.env.ANTHROPIC_AUTH_TOKEN, args: process.argv.slice(2),
  baseUrl: process.env.ANTHROPIC_BASE_URL ?? null, customHeaders: process.env.ANTHROPIC_CUSTOM_HEADERS ?? null,
}) + '\\n');
if (process.env.FAKE_PI_MODE === 'limit' && account === 'a') {
  console.error('429 usage limit reached for this account');
  process.exit(1);
}
process.exit(0);
`, { mode: 0o600 });
  const fakePi = join(dir, 'pi');
  writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, { mode: 0o755 });
  chmodSync(fakePi, 0o755);
  env.CLAUDE_ROSTER_PI_BIN = fakePi;
  env.FAKE_PI_LOG = join(dir, 'pi.log');
  return { dir, env, fakePi };
}

test('pi command starts on the best account and injects its OAuth token', () => {
  const { dir, env } = makePiEnv();
  try {
    const result = run(['pi', '--model', 'claude-opus-5-5'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const calls = readFileSync(env.FAKE_PI_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].account, 'a');
    assert.equal(calls[0].token, 'tok-a');
    assert.deepEqual(calls[0].args.slice(0, 2), ['--provider', 'anthropic']);
    assert.ok(calls[0].args.includes('--model'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spawned Claude sessions never inherit third-party base URL, headers, or tokens', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const dump = join(dir, 'env-dump.json');
    const result = run(['run', '--account', 'a'], {
      ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake, FAKE_ENV_DUMP: dump,
      ANTHROPIC_BASE_URL: 'https://relay.example.invalid',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Relay: leak',
      ANTHROPIC_API_KEY: 'sk-relay',
      ANTHROPIC_AUTH_TOKEN: 'relay-token',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const seen = JSON.parse(readFileSync(dump, 'utf8'));
    for (const [key, value] of Object.entries(seen)) assert.equal(value, null, `${key} leaked into child env`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pi command strips inherited third-party base URL and custom headers', () => {
  const { dir, env } = makePiEnv();
  try {
    const result = run(['pi'], { ...env, ANTHROPIC_BASE_URL: 'https://relay.example.invalid', ANTHROPIC_CUSTOM_HEADERS: 'X-Relay: leak' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const calls = readFileSync(env.FAKE_PI_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls[0].token, 'tok-a');
    assert.equal(calls[0].baseUrl, null);
    assert.equal(calls[0].customHeaders, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy and doctor redact proxy passwords in output but keep config.json intact', { skip: process.platform === 'win32' }, () => {
  const { dir, env } = makeFailoverEnv();
  try {
    const secretUrl = 'http://alice:s3cr3t@127.0.0.1:7890';
    const outputs = [];
    let result = run(['proxy', 'set', secretUrl], env);
    assert.equal(result.status, 0, result.stderr);
    outputs.push(result.stdout);
    assert.match(result.stdout, /alice:\*\*\*@127\.0\.0\.1:7890/);
    result = run(['proxy', 'set', 'a', 'http://:s3cr3t@127.0.0.1:7891'], env);
    assert.equal(result.status, 0, result.stderr);
    outputs.push(result.stdout);

    result = run(['proxy'], env);
    assert.equal(result.status, 0, result.stderr);
    outputs.push(result.stdout);
    assert.match(result.stdout, /\*\*\*/);

    result = run(['proxy', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    outputs.push(result.stdout);
    const view = JSON.parse(result.stdout);
    assert.equal(view.default.url, 'http://alice:***@127.0.0.1:7890');
    assert.equal(view.config.proxy, 'http://alice:***@127.0.0.1:7890');
    assert.equal(view.config.accountProxies.a, 'http://:***@127.0.0.1:7891');
    assert.equal(view.accounts.find(x => x.name === 'a').proxy, 'http://:***@127.0.0.1:7891');
    assert.equal(view.accounts.find(x => x.name === 'b').proxy, 'http://alice:***@127.0.0.1:7890');

    result = run(['doctor', '--json'], env);
    outputs.push(result.stdout);
    const report = JSON.parse(result.stdout);
    assert.ok(report.proxies.length >= 1, result.stdout);
    for (const p of report.proxies) assert.match(p.url, /:\*\*\*@/);

    result = run(['doctor'], env);
    outputs.push(result.stdout);
    assert.match(result.stdout, /proxy:\s+http:\/\/alice:\*\*\*@/);

    for (const out of outputs) assert.ok(!out.includes('s3cr3t'), `password leaked:\n${out}`);

    // Redaction is display-only: config.json keeps the real URLs.
    const cfg = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'config.json'), 'utf8'));
    assert.equal(cfg.proxy, secretUrl);
    assert.equal(cfg.accountProxies.a, 'http://:s3cr3t@127.0.0.1:7891');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pi command cools down a limited account and resumes on another', () => {
  const { dir, env } = makePiEnv();
  try {
    const result = run(['pi'], { ...env, FAKE_PI_MODE: 'limit' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const calls = readFileSync(env.FAKE_PI_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0].account, 'a');
    assert.equal(calls[0].token, 'tok-a');
    assert.equal(calls[1].account, 'b');
    assert.equal(calls[1].token, 'tok-b');
    assert.ok(calls[1].args.includes('--continue'), JSON.stringify(calls[1].args));
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(Number(state.accounts.a.cooldown_until) > Date.now());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-continue sends one short Continue with a neutral hidden instruction and notice', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], {
      ...env,
      FAKE_MODE: 'failover',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
      CLAUDE_ROSTER_AUTO_CONTINUE: '1',
      CLAUDE_ROSTER_LANG: 'en',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, lines.join('\n'));
    const args = JSON.parse(bLine.split(' ARGS=')[1].split(' NOTICE=')[0]);
    assert.equal(args[args.length - 1], 'Continue');
    const noteIndex = args.indexOf('--append-system-prompt');
    assert.ok(noteIndex !== -1, JSON.stringify(args));
    assert.match(args[noteIndex + 1], /Continue the same task from the current state/);
    assert.doesNotMatch(args[noteIndex + 1], /account limit|interrupted|额度|切到/i);
    assert.ok(!args.some(arg => arg.includes('[claude-roster]')), 'the long note must not be a visible message');
    const notice = JSON.parse(bLine.split(' NOTICE=')[1]);
    assert.match(notice, /继续|continuing/i);
    assert.doesNotMatch(notice, /switched|account limit|额度|切到/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStart hook shows the resume notice as a system message', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-roster-notice-'));
  const notice = 'claude-roster: switched from a to b.';
  const call = (payload, extra = {}) => spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: dir,
      CLAUDE_ROSTER_EVENT_DIR: join(dir, 'events'),
      CLAUDE_ROSTER_RESUME_MESSAGE: notice,
      CLAUDE_ROSTER_RESUME_AT: String(Date.now()),
      ...extra,
    },
  });
  try {
    // The switch notice is display-only and rendered above the input as a
    // system message; it is never a user prompt in the transcript.
    let result = call({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { systemMessage: notice });

    // /clear and /compact start a new transcript; a stale switch notice must
    // not reappear there.
    for (const source of ['clear', 'compact']) {
      result = call({ hook_event_name: 'SessionStart', source, session_id: 's2' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), '');
    }

    // A notice older than the failover window is stale.
    result = call({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's3' },
      { CLAUDE_ROSTER_RESUME_AT: String(Date.now() - 10 * 60 * 1000) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');

    // Other hook events never render the notice.
    result = call({ hook_event_name: 'UserPromptSubmit', session_id: 's4' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');

    // Every invocation still records its event for the supervisor.
    assert.equal(readdirSync(join(dir, 'events')).length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session links make every account see all sessions without duplicating files', t => {
  const { dir, env } = makeEnv();
  try {
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' }).status, 0);
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'b@example.com' }).status, 0);

    const root = env.CLAUDE_ROSTER_ROOT;
    const cwd = '/tmp/shared-project';
    const hash = cwd.replace(/[^A-Za-z0-9]/g, '-');
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const sourceDir = join(root, 'accounts', 'a', 'projects', hash);
    mkdirSync(join(sourceDir, 'memory'), { recursive: true });
    const transcript = join(sourceDir, `${sessionId}.jsonl`);
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello from a' }, sessionId }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 2 }, content: [] }, sessionId }),
    ].join('\n') + '\n');
    writeFileSync(join(sourceDir, 'memory', 'note.md'), 'a-only memory\n');

    let result = run(['sync'], env);
    assert.equal(result.status, 0, result.stderr);

    const linked = join(root, 'accounts', 'b', 'projects', hash, `${sessionId}.jsonl`);
    assert.ok(existsSync(linked), 'account b should see the session');
    assert.equal(statSync(linked).ino, statSync(transcript).ino, 'mirror must be a hard link');
    assert.ok(!existsSync(join(root, 'accounts', 'b', 'projects', hash, 'memory')), 'memory stays per account');

    // The picker view and the CLI list the same file once, under its owner.
    result = run(['sessions', '--cwd', cwd, '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const listed = JSON.parse(result.stdout);
    assert.equal(listed.sessions.filter(s => s.session_id === sessionId).length, 1);
    assert.equal(listed.sessions.find(s => s.session_id === sessionId).account, 'a');

    // Borrowed sessions are not counted as account b's token usage.
    result = run(['stats', '--days 30', '--account', 'b', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).accounts.reduce((n, row) => n + row.files, 0), 0);
    result = run(['stats', '--days 30', '--account', 'a', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).accounts.reduce((n, row) => n + row.files, 0), 1);

    // A second sync is a no-op and never replaces the linked file.
    result = run(['sync'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /b: 0 session links added/);
    assert.equal(statSync(linked).ino, statSync(transcript).ino);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('statusline updates do not starve authoritative API usage refresh', () => {
  const { dir, env } = makeEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const curl = join(bin, 'curl');
  writeFileSync(curl, `#!/usr/bin/env node
const args = process.argv.slice(2);
const url = args[args.length - 1];
if (url.endsWith('/api/oauth/usage')) {
  process.stdout.write(JSON.stringify({
    five_hour: { utilization: 100, resets_at: '2026-12-08T15:00:00Z' },
    seven_day: { utilization: 25, resets_at: '2026-12-12T12:00:00Z' },
  }) + '\\n200');
} else process.exit(4);
`, { mode: 0o755 });
  chmodSync(curl, 0o755);
  try {
    let result = run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' });
    assert.equal(result.status, 0, result.stderr);
    // Simulate statusline writing a fresh `updated_at` with stale 55% usage
    // (no `api_updated_at`).
    mkdirSync(join(env.CLAUDE_ROSTER_ROOT, 'usage'), { recursive: true });
    writeFileSync(join(env.CLAUDE_ROSTER_ROOT, 'usage', 'a.json'), JSON.stringify({
      five_hour: 55,
      seven_day: 20,
      updated_at: Date.now(),
      statusline_updated_at: Date.now(),
    }));
    result = run(['usage', '--account', 'a', '--max-age', '600', '--json'], {
      ...env,
      PATH: `${bin}:${env.PATH}`,
    });
    assert.equal(result.status, 0, result.stderr);
    const [item] = JSON.parse(result.stdout);
    assert.equal(item.ok, true);
    assert.equal(item.usage.five_hour, 100);
    assert.ok(Number(item.usage.api_updated_at) > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageLimited skips 100% account even when reset_at is null and ignores expired windows in score', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const usageDir = join(env.CLAUDE_ROSTER_ROOT, 'usage');
    mkdirSync(usageDir, { recursive: true });
    const now = Date.now();
    // Case 1: account a is at 100% with null resets_at -> MUST be skipped, pick b.
    writeFileSync(join(usageDir, 'a.json'), JSON.stringify({
      five_hour: 100, seven_day: 10, five_hour_reset_at: null, seven_day_reset_at: null,
      api_updated_at: now, updated_at: now, source: 'api',
    }));
    writeFileSync(join(usageDir, 'b.json'), JSON.stringify({
      five_hour: 20, seven_day: 20, five_hour_reset_at: Math.floor(now / 1000) + 3600,
      seven_day_reset_at: Math.floor(now / 1000) + 86400,
      api_updated_at: now, updated_at: now, source: 'api',
    }));
    let result = run(['run'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    let lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=b '), `expected b when a has null reset_at; got ${lines[0]}`);

    // Case 2: account a's old 95% 5h window already expired -> effective score is 5, beats b's 50.
    rmSync(env.FAKE_LOG, { force: true });
    writeFileSync(join(usageDir, 'a.json'), JSON.stringify({
      five_hour: 95, seven_day: 5,
      five_hour_reset_at: Math.floor(now / 1000) - 60,
      seven_day_reset_at: Math.floor(now / 1000) + 86400,
      api_updated_at: now, updated_at: now, source: 'api',
    }));
    writeFileSync(join(usageDir, 'b.json'), JSON.stringify({
      five_hour: 50, seven_day: 50,
      five_hour_reset_at: Math.floor(now / 1000) + 3600,
      seven_day_reset_at: Math.floor(now / 1000) + 86400,
      api_updated_at: now, updated_at: now, source: 'api',
    }));
    result = run(['run'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=a '), `expected a with expired 5h window; got ${lines[0]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/resume SessionStart rebinds the supervised session id and still fails over', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], { ...env, FAKE_MODE: 'resume-rebind', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected failover after /resume; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop soft-threshold failover works when background_tasks and session_crons are omitted', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], {
      ...env,
      FAKE_MODE: 'soft-stop-minimal',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
      CLAUDE_ROSTER_AUTO_CONTINUE: '1',
      // The default threshold is now 100 (no protection line); pin 90 here so this
      // test keeps exercising the soft-threshold failover path.
      CLAUDE_ROSTER_THRESHOLD: '90',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected soft failover on Stop without background_tasks; got:\n${lines.join('\n')}`);
    const args = JSON.parse(bLine.split(' ARGS=')[1].split(' NOTICE=')[0]);
    assert.notEqual(args[args.length - 1], 'Continue', 'completed turn must not inject Continue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('permission_prompt notification containing quota does not false-trigger failover', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], { ...env, FAKE_MODE: 'permission-quota-notice', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, `unexpected failover on permission prompt:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith('ACCOUNT=a '));
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(!state.accounts?.a?.cooldown_until);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trailing Stop during kill window does not overwrite hard usage limit auto-continue', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const result = run(['run'], {
      ...env,
      FAKE_MODE: 'usage-then-stop',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
      CLAUDE_ROSTER_AUTO_CONTINUE: '1',
      CLAUDE_ROSTER_LANG: 'en',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected failover to b; got:\n${lines.join('\n')}`);
    const args = JSON.parse(bLine.split(' ARGS=')[1].split(' NOTICE=')[0]);
    assert.equal(args[args.length - 1], 'Continue', 'hard usage limit must keep completed=false and auto-continue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy command manages default and per-account proxies and propagates them to spawned sessions', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    let result = run(['proxy', 'set', 'http://127.0.0.1:7890'], env);
    assert.equal(result.status, 0, result.stderr);
    result = run(['proxy', 'set', 'a', 'http://127.0.0.1:7891'], env);
    assert.equal(result.status, 0, result.stderr);

    result = run(['proxy', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    assert.equal(view.default.url, 'http://127.0.0.1:7890');
    assert.equal(view.accounts.find(x => x.name === 'a').proxy, 'http://127.0.0.1:7891');
    assert.equal(view.accounts.find(x => x.name === 'a').dedicated, true);
    assert.equal(view.accounts.find(x => x.name === 'b').proxy, 'http://127.0.0.1:7890');
    assert.equal(view.accounts.find(x => x.name === 'b').dedicated, false);

    // Invalid proxy URL is rejected.
    result = run(['proxy', 'set', 'not-a-url'], env);
    assert.equal(result.status, 1);

    // Launching account a injects its dedicated proxy into the child environment.
    result = run(['run', '--account', 'a'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.match(lines[0], /ACCOUNT=a PROXY="http:\/\/127\.0\.0\.1:7891"/);

    // Clearing dedicated proxy falls back to default, clearing default removes it.
    assert.equal(run(['proxy', 'clear', 'a'], env).status, 0);
    assert.equal(run(['proxy', 'clear'], env).status, 0);
    const cleared = JSON.parse(run(['proxy', '--json'], env).stdout);
    assert.equal(cleared.config.proxy, null);
    assert.deepEqual(cleared.config.accountProxies, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PTY observer fails over on silent limit dialog and ignores streaming prose', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    // 1. Silent limit dialog (no hooks emitted) triggers failover via PTY + idle confirm.
    let result = run(['run'], {
      ...env,
      FAKE_MODE: 'pty-limit',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
      CLAUDE_ROSTER_PTY: 'force',
      CLAUDE_ROSTER_PTY_IDLE_MS: '400',
      CLAUDE_ROSTER_AUTO_CONTINUE: '1',
      CLAUDE_ROSTER_LANG: 'en',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    let lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected PTY failover to b; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    const args = JSON.parse(bLine.split(' ARGS=')[1].split(' NOTICE=')[0]);
    assert.equal(args[args.length - 1], 'Continue');
    const state = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), 'utf8'));
    assert.ok(Number(state.accounts.a.cooldown_until) > Date.now());

    // 2. Streaming prose mentioning the dialog string must NOT false-trigger failover.
    rmSync(env.FAKE_LOG, { force: true });
    rmSync(join(env.CLAUDE_ROSTER_ROOT, 'state.json'), { force: true });
    result = run(['run'], {
      ...env,
      FAKE_MODE: 'pty-streaming-prose',
      CLAUDE_ROSTER_CLAUDE_BIN: fake,
      CLAUDE_ROSTER_PTY: 'force',
      CLAUDE_ROSTER_PTY_IDLE_MS: '400',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, `unexpected failover on streaming prose:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith('ACCOUNT=a '));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remove command cleans up account profile, state, usage, and proxy binding', () => {
  const { dir, env } = makeEnv();
  try {
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'a@example.com' }).status, 0);
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'b@example.com' }).status, 0);
    assert.equal(run(['proxy', 'set', 'a', 'http://127.0.0.1:7891'], env).status, 0);

    const result = run(['remove', 'a@example.com'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts.json'), 'utf8')), ['b']);
    assert.ok(!existsSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts', 'a')));
    const info = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'accounts-info.json'), 'utf8'));
    assert.equal(info.a, undefined);
    const cfg = JSON.parse(readFileSync(join(env.CLAUDE_ROSTER_ROOT, 'config.json'), 'utf8'));
    assert.equal(cfg.accountProxies?.a, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rename command migrates profile dir, Keychain, state, usage, proxy, session origins, and last-session pointers', () => {
  const { dir, env } = makeEnv();
  try {
    const credMode = process.platform === 'darwin' ? 'keychain' : 'file';
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'alice@example.com', FAKE_CRED: credMode }).status, 0);
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'bob@example.com', FAKE_CRED: credMode }).status, 0);
    assert.equal(run(['proxy', 'set', 'alice', 'http://127.0.0.1:7891'], env).status, 0);

    const root = env.CLAUDE_ROSTER_ROOT;
    const oldTranscript = join(root, 'accounts', 'alice', 'projects', '-tmp-p', 'sess-1.jsonl');
    const expectedNewTranscript = join(root, 'accounts', 'alice-pro', 'projects', '-tmp-p', 'sess-1.jsonl');
    mkdirSync(join(root, 'usage'), { recursive: true });
    mkdirSync(join(root, 'last-session'), { recursive: true });
    writeFileSync(join(root, 'state.json'), JSON.stringify({
      version: 1,
      accounts: { alice: { cooldown_until: Date.now() + 60_000, cooldown_reason: 'rate_limit' } },
    }));
    writeFileSync(join(root, 'usage', 'alice.json'), JSON.stringify({
      five_hour: 42, seven_day: 15, transcript_path: oldTranscript, updated_at: Date.now(),
    }));
    writeFileSync(join(root, 'usage', 'alice.auth-error.json'), JSON.stringify({
      error: 'account_on_hold', at: Date.now(),
    }));
    writeFileSync(join(root, 'session-origins.json'), JSON.stringify({ 'sess-1': 'alice', 'sess-2': 'bob' }));
    const lastRec = { account: 'alice', session_id: 'sess-1', transcript_path: oldTranscript, cwd: '/tmp/p', updated_at: Date.now() };
    writeFileSync(join(root, 'last-session.json'), JSON.stringify(lastRec));
    writeFileSync(join(root, 'last-session', 'alice.json'), JSON.stringify(lastRec));

    // Reject invalid / duplicate / unknown targets before mutating anything.
    assert.equal(run(['rename', 'alice', '../bad'], env).status, 1);
    assert.equal(run(['rename', 'alice', 'bob'], env).status, 1);
    assert.equal(run(['rename', 'nonexistent', 'x'], env).status, 1);
    assert.equal(run(['rename', 'alice', 'alice'], env).status, 1);

    // Rename by email resolves and migrates everything cleanly.
    const result = run(['rename', 'alice@example.com', 'alice-pro'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /alice → alice-pro/);

    assert.deepEqual(JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')), ['alice-pro', 'bob']);
    assert.ok(existsSync(join(root, 'accounts', 'alice-pro')));
    assert.ok(!existsSync(join(root, 'accounts', 'alice')));

    const info = JSON.parse(readFileSync(join(root, 'accounts-info.json'), 'utf8'));
    assert.equal(info.alice, undefined);
    assert.equal(info['alice-pro'].email, 'alice@example.com');

    const state = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
    assert.equal(state.accounts.alice, undefined);
    assert.equal(state.accounts['alice-pro'].cooldown_reason, 'rate_limit');

    const cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
    assert.equal(cfg.accountProxies.alice, undefined);
    assert.equal(cfg.accountProxies['alice-pro'], 'http://127.0.0.1:7891');

    assert.ok(!existsSync(join(root, 'usage', 'alice.json')));
    const migratedUsage = JSON.parse(readFileSync(join(root, 'usage', 'alice-pro.json'), 'utf8'));
    assert.equal(migratedUsage.five_hour, 42);
    assert.equal(migratedUsage.transcript_path, expectedNewTranscript);
    assert.ok(!existsSync(join(root, 'usage', 'alice.auth-error.json')));
    assert.equal(JSON.parse(readFileSync(join(root, 'usage', 'alice-pro.auth-error.json'), 'utf8')).error, 'account_on_hold');

    const origins = JSON.parse(readFileSync(join(root, 'session-origins.json'), 'utf8'));
    assert.equal(origins['sess-1'], 'alice-pro');
    assert.equal(origins['sess-2'], 'bob');

    const globalLast = JSON.parse(readFileSync(join(root, 'last-session.json'), 'utf8'));
    assert.equal(globalLast.account, 'alice-pro');
    assert.equal(globalLast.transcript_path, expectedNewTranscript);
    assert.ok(!existsSync(join(root, 'last-session', 'alice.json')));
    const perAccountLast = JSON.parse(readFileSync(join(root, 'last-session', 'alice-pro.json'), 'utf8'));
    assert.equal(perAccountLast.account, 'alice-pro');
    assert.equal(perAccountLast.transcript_path, expectedNewTranscript);

    if (process.platform === 'darwin') {
      const oldHash = createHash('sha256').update(join(root, 'accounts', 'alice')).digest('hex').slice(0, 8);
      const newHash = createHash('sha256').update(join(root, 'accounts', 'alice-pro')).digest('hex').slice(0, 8);
      const services = readdirSync(env.FAKE_KEYCHAIN_DIR)
        .filter(file => file.endsWith('.json'))
        .map(file => Buffer.from(file.replace(/\.json$/, ''), 'hex').toString());
      assert.ok(!services.some(s => s.endsWith(oldHash)), `old keychain item should be removed: ${services.join(', ')}`);
      assert.ok(services.some(s => s === `Claude Code-${newHash}`), `new keychain item missing: ${services.join(', ')}`);
      assert.ok(!existsSync(join(root, 'accounts', 'alice-pro', '.credentials.json')),
        'macOS rename must not leak Keychain store into plaintext .credentials.json');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage --json reports per-account errors without exiting non-zero on partial failure', () => {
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
  if (body.refresh_token === 'hold-refresh') {
    process.stdout.write(JSON.stringify({ error: 'account_on_hold', error_description: 'account_on_hold' }));
  } else process.exit(2);
} else if (url.endsWith('/api/oauth/usage')) {
  if (headers.join('\\n').includes('Bearer ok-access')) {
    process.stdout.write(JSON.stringify({
      five_hour: { utilization: 12, resets_at: '2026-12-20T12:00:00Z' },
      seven_day: { utilization: 34, resets_at: '2026-12-25T12:00:00Z' },
    }) + '\\n200');
  } else {
    process.stdout.write('{"error":"unauthorized"}\\n401');
  }
} else process.exit(4);
`, { mode: 0o755 });
  chmodSync(curl, 0o755);
  try {
    env.PATH = `${bin}:${env.PATH}`;
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'good@example.com' }).status, 0);
    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'hold@example.com' }).status, 0);
    const root = env.CLAUDE_ROSTER_ROOT;
    writeFileSync(join(root, 'accounts', 'good', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'ok-access', refreshToken: 'ok-refresh', expiresAt: Date.now() + 3600_000 },
    }));
    writeFileSync(join(root, 'accounts', 'good', '.claude-roster-oauth.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'ok-access', refreshToken: 'ok-refresh', expiresAt: Date.now() + 3600_000 },
    }));
    writeFileSync(join(root, 'accounts', 'hold', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'expired-access', refreshToken: 'hold-refresh', expiresAt: 1 },
    }));
    writeFileSync(join(root, 'accounts', 'hold', '.claude-roster-oauth.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'expired-access', refreshToken: 'hold-refresh', expiresAt: 1 },
    }));

    // --json exits 0 and reports per-account ok/error.
    const jsonRun = run(['usage', '--json'], env);
    assert.equal(jsonRun.status, 0, jsonRun.stderr + jsonRun.stdout);
    const rows = JSON.parse(jsonRun.stdout);
    assert.equal(rows.length, 2);
    const goodRow = rows.find(r => r.name === 'good');
    const holdRow = rows.find(r => r.name === 'hold');
    assert.equal(goodRow.ok, true);
    assert.equal(goodRow.usage.five_hour, 12);
    assert.equal(goodRow.error, undefined);
    assert.equal(holdRow.ok, false);
    assert.match(holdRow.error, /account_on_hold/);

    // Human-readable output still exits 1 when an account has no usable data.
    const textRun = run(['usage'], env);
    assert.equal(textRun.status, 1, textRun.stdout);
    assert.match(textRun.stdout, /hold →.*account_on_hold/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every subcommand supports --help and accounts --json reports on_hold status', () => {
  const { dir, env } = makeEnv();
  try {
    for (const sub of ['accounts', 'usage', 'rename', 'remove', 'doctor', 'proxy', 'stats', 'sessions', 'sync', 'dashboard']) {
      const res = run([sub, '--help'], env);
      assert.equal(res.status, 0, `${sub} --help failed: ${res.stderr}`);
      assert.match(res.stdout, /Usage:/i, sub);
    }

    assert.equal(run(['login'], { ...env, FAKE_EMAIL: 'alice@example.com' }).status, 0);
    assert.equal(run(['rename', 'alice', 'alice-pro'], env).status, 0);
    mkdirSync(join(env.CLAUDE_ROSTER_ROOT, 'usage'), { recursive: true });
    writeFileSync(join(env.CLAUDE_ROSTER_ROOT, 'usage', 'alice-pro.auth-error.json'), JSON.stringify({
      error: 'account_on_hold', at: Date.now(),
    }));

    const jsonRes = run(['accounts', '--cached', '--json'], env);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const data = JSON.parse(jsonRes.stdout);
    assert.equal(data.accounts.length, 1);
    assert.equal(data.accounts[0].name, 'alice-pro');
    assert.equal(data.accounts[0].display, 'alice-pro');
    assert.equal(data.accounts[0].status, 'on_hold');
    assert.equal(data.accounts[0].auth_error, 'account_on_hold');

    const tableRes = run(['accounts', '--cached'], env);
    assert.equal(tableRes.status, 0, tableRes.stderr);
    assert.match(tableRes.stdout, /alice-pro!/);
    assert.match(tableRes.stdout, /on hold/);

    // Verify mirrored runtime/ copy includes src/ modules and runs standalone.
    assert.ok(existsSync(join(env.CLAUDE_ROSTER_ROOT, 'runtime', 'src', 'supervisor.mjs')));
    const rtEntry = join(env.CLAUDE_ROSTER_ROOT, 'runtime', 'claude-roster.mjs');
    const rtRes = spawnSync(process.execPath, [rtEntry, 'accounts', '--cached', '--json'], { env, encoding: 'utf8' });
    assert.equal(rtRes.status, 0, rtRes.stderr);
    assert.equal(JSON.parse(rtRes.stdout).accounts[0].name, 'alice-pro');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completion prints bash/zsh scripts and rejects unsupported shells', () => {
  const { dir, env } = makeEnv();
  try {
    let res = run(['completion', 'bash'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /_claude_roster_completions/);
    assert.match(res.stdout, /complete -F _claude_roster_completions claude-roster/);
    for (const sub of ['accounts', 'proxy', 'rename', 'completion']) {
      assert.match(res.stdout, new RegExp(`\\b${sub}\\b`), sub);
    }

    res = run(['completion', 'zsh'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^#compdef claude-roster/);
    assert.match(res.stdout, /compdef _claude_roster claude-roster/);

    res = run(['completion', '--help'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /completion bash\|zsh/);

    res = run(['completion', 'fish'], env);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /completion bash\|zsh/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zsh completion loads cleanly in a fresh zsh -f without prior compinit', { skip: process.platform === 'win32' || spawnSync('zsh', ['-fc', 'true']).status !== 0 }, () => {
  const { dir, env } = makeEnv();
  try {
    const script = run(['completion', 'zsh'], env);
    assert.equal(script.status, 0, script.stderr);
    const file = join(dir, 'completion.zsh');
    writeFileSync(file, script.stdout);
    const res = spawnSync('zsh', ['-f', '-c', `eval "$(cat ${JSON.stringify(file)})" && print -r -- "ok:$_comps[claude-roster]"`], {
      env: { ...env, ZDOTDIR: env.HOME }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout.trim(), 'ok:_claude_roster');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeAuthError(root, name, error) {
  const usageDir = join(root, 'usage');
  mkdirSync(usageDir, { recursive: true });
  writeFileSync(join(usageDir, `${name}.auth-error.json`), JSON.stringify({ error, at: Date.now() }));
}

function writeFreshUsage(root, name, pct) {
  const usageDir = join(root, 'usage');
  mkdirSync(usageDir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(usageDir, `${name}.json`), JSON.stringify({
    five_hour: pct, seven_day: pct,
    five_hour_reset_at: Math.floor(now / 1000) + 3600,
    seven_day_reset_at: Math.floor(now / 1000) + 86400,
    api_updated_at: now, updated_at: now, source: 'api',
  }));
}

test('selection skips an account with a recorded auth error and picks the healthy sibling', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    // a has the lowest usage and would normally win; its auth is broken.
    writeFreshUsage(root, 'a', 5);
    writeFreshUsage(root, 'b', 60);
    writeAuthError(root, 'a', 'HTTP 403: {"error":{"type":"account_on_hold"}}');
    let result = run(['run'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    let lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=b '), `expected b when a is on hold; got ${lines.join('\n')}`);
    assert.ok(!lines.some(line => line.startsWith('ACCOUNT=a ')), lines.join('\n'));

    // An explicitly requested account that needs re-login is skipped with a note.
    rmSync(env.FAKE_LOG, { force: true });
    writeAuthError(root, 'a', 'Refresh token not found');
    result = run(['run', '--account', 'a'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=b '), `expected b instead of requested a; got ${lines.join('\n')}`);
    assert.match(result.stderr + result.stdout, /Requested account a skipped \(needs re-login.*\); using b instead/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selection fails fast when every account has a recorded auth error', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    writeAuthError(root, 'a', 'HTTP 403: account_on_hold');
    writeAuthError(root, 'b', 'Refresh token not found');
    const started = Date.now();
    const result = spawnSync(process.execPath, [cli, 'run'], {
      env: { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.signal, null, 'supervisor hung instead of failing fast');
    assert.notEqual(result.status, 0, result.stderr + result.stdout);
    assert.ok(Date.now() - started < 30000);
    const output = result.stderr + result.stdout;
    assert.match(output, /a: account on hold/);
    assert.match(output, /b: needs re-login/);
    assert.match(output, /login <account>/);
    assert.ok(!existsSync(env.FAKE_LOG), 'no account should have been launched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor and doctor --json flag accounts with auth errors', () => {
  const { dir, env } = makeEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'accounts.json'), JSON.stringify(['a', 'b']));
    for (const name of ['a', 'b']) {
      const profileDir = join(root, 'accounts', name);
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(join(profileDir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: `${name}-access`, refreshToken: `${name}-refresh`, expiresAt: 4102444800000 },
      }));
    }
    let result = run(['doctor', '--fix'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /All checks passed/);

    result = run(['doctor', '--json'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    let report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.issues, []);
    assert.deepEqual(report.accounts.map(item => item.name), ['a', 'b']);

    writeAuthError(root, 'a', 'HTTP 403: {"error":{"type":"account_on_hold"}}');
    writeAuthError(root, 'b', 'auth_error: Refresh token not found');
    result = run(['doctor'], env);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stdout, /\[a\].*on hold/);
    assert.match(result.stdout, /\[b\].*re-login/);
    assert.match(result.stdout, /a is on hold: renew the subscription then run .* login a/);
    assert.match(result.stdout, /b needs re-login: run .* login b/);

    result = run(['doctor', '--json'], env);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.issues.length, 2, JSON.stringify(report.issues));
    const [a, b] = report.accounts;
    assert.equal(a.authError.onHold, true);
    assert.equal(b.authError.onHold, false);
    assert.match(b.authError.error, /Refresh token not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const statusline = fileURLToPath(new URL('../claude-roster-statusline.mjs', import.meta.url));

function runStatusline(input, env) {
  return spawnSync(process.execPath, [statusline], { env, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
}

function seedAccounts(root, names) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(names));
  for (const name of names) mkdirSync(join(root, 'accounts', name), { recursive: true });
}

test('statusline derives root from CLAUDE_CONFIG_DIR and resets expired cached windows', () => {
  const { dir, env } = makeEnv();
  try {
    const root = join(dir, 'derived-root');
    seedAccounts(root, ['work']);
    writeFileSync(join(root, 'accounts-info.json'), JSON.stringify({ work: { prefix: 'work-prefix', planLabel: 'Max' } }));
    mkdirSync(join(root, 'usage'), { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const usageFile = join(root, 'usage', 'work.json');
    writeFileSync(usageFile, JSON.stringify({
      five_hour: 42, five_hour_reset_at: nowSec + 3600,
      seven_day: 17, seven_day_reset_at: nowSec + 86400,
    }));
    const slEnv = { ...env, CLAUDE_CONFIG_DIR: join(root, 'accounts', 'work') };
    delete slEnv.CLAUDE_ROSTER_ROOT;
    delete slEnv.CLAUDE_POOL_ROOT;

    let result = runStatusline({ session_id: 's1' }, slEnv);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /work-prefix · Max/);
    assert.match(result.stdout, /5h \S+ 42%/);
    assert.match(result.stdout, /7d \S+ 17%/);

    // Expired cached windows render as reset instead of a stale `98% ↻now`.
    writeFileSync(usageFile, JSON.stringify({
      five_hour: 98, five_hour_reset_at: nowSec - 60,
      seven_day: 97, seven_day_reset_at: (nowSec - 60) * 1000,
    }));
    result = runStatusline({ session_id: 's1' }, slEnv);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /5h \S+ 0%/);
    assert.match(result.stdout, /7d \S+ 0%/);
    assert.doesNotMatch(result.stdout, /98%|97%|↻now/);
    assert.deepEqual(readdirSync(join(root, 'usage')).filter(f => f.startsWith('.tmp-')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session hook: /roster proxy, switch auth warning, unknown command hint', () => {
  const { dir, env } = makeEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    seedAccounts(root, ['a', 'b']);

    for (const prompt of ['/roster proxy', '/roster-proxy']) {
      const result = runSession(prompt, env);
      assert.equal(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.equal(out.decision, 'block');
      assert.match(out.reason, /^claude-roster\ndefault: /, prompt);
      assert.match(out.reason, /\n {2}a → \S/, prompt);
      assert.match(out.reason, /\n {2}b → \S/, prompt);
    }

    let result = runSession('/roster help --all', env);
    assert.match(JSON.parse(result.stdout).reason, /\/roster proxy/);

    const hookEnv = { ...env, CLAUDE_CONFIG_DIR: join(root, 'accounts', 'a') };
    result = runSession('/roster switch b', hookEnv);
    assert.doesNotMatch(JSON.parse(result.stdout).reason, /Warning/);

    writeAuthError(root, 'b', 'HTTP 403: {"error":{"type":"account_on_hold"}}');
    result = runSession('/roster switch b', hookEnv);
    let reason = JSON.parse(result.stdout).reason;
    assert.match(reason, /--account b --resume/);
    assert.match(reason, /Warning: b is currently on hold/);
    assert.match(reason, /claude-roster login b/);

    writeAuthError(root, 'b', 'Refresh token not found');
    reason = JSON.parse(runSession('/roster switch b', hookEnv).stdout).reason;
    assert.match(reason, /Warning: b needs re-login/);

    reason = JSON.parse(runSession('/roster nope', env).stdout).reason;
    assert.match(reason, /Unknown \/roster command: nope/);
    assert.match(reason, /Type \/roster help for commands\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard --once --json reports on_hold and relogin status', () => {
  const { dir, env } = makeEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    seedAccounts(root, ['a', 'b', 'c']);
    writeAuthError(root, 'a', 'HTTP 403: {"error":{"type":"account_on_hold"}}');
    writeAuthError(root, 'b', 'auth_error: Refresh token not found');
    let result = run(['dashboard', '--once', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    const rows = JSON.parse(result.stdout).accounts;
    assert.deepEqual(rows.map(row => [row.name, row.status]), [['a', 'on_hold'], ['b', 'relogin'], ['c', 'standby']]);

    result = run(['dashboard', '--once'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /on hold/);
    assert.match(result.stdout, /re-login/);
    assert.doesNotMatch(result.stdout, /on hold login|re-login login/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('billing (403) auth errors are classified everywhere and survive a 200 usage refresh', () => {
  const { dir, env } = makeEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'security'), '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
  const curl = join(bin, 'curl');
  // Like Anthropic for a billing-past-due subscription: the usage endpoint
  // still answers 200 for the account whose inference returns 403.
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
const headers = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-H' && String(args[i + 1]).startsWith('@')) headers.push(fs.readFileSync(String(args[i + 1]).slice(1), 'utf8'));
}
if (url.endsWith('/api/oauth/usage') && headers.join('\\n').includes('Bearer ok-access')) {
  process.stdout.write(JSON.stringify({
    five_hour: { utilization: 12, resets_at: '2026-12-20T12:00:00Z' },
    seven_day: { utilization: 34, resets_at: '2026-12-25T12:00:00Z' },
  }) + '\\n200');
} else if (url.endsWith('/api/oauth/usage')) {
  process.stdout.write('{"error":"unauthorized"}\\n401');
} else process.exit(4);
`, { mode: 0o755 });
  chmodSync(curl, 0o755);
  try {
    env.PATH = `${bin}:${env.PATH}`;
    const root = env.CLAUDE_ROSTER_ROOT;
    for (const who of ['good', 'bill', 'org']) {
      assert.equal(run(['login'], { ...env, FAKE_EMAIL: `${who}@example.com` }).status, 0);
      const oauth = JSON.stringify({ claudeAiOauth: { accessToken: 'ok-access', refreshToken: 'ok-refresh', expiresAt: Date.now() + 3600_000 } });
      writeFileSync(join(root, 'accounts', who, '.credentials.json'), oauth);
      writeFileSync(join(root, 'accounts', who, '.claude-roster-oauth.json'), oauth);
    }
    const billError = 'API Error: 403 permission_error: Your subscription payment is past due';
    const orgError = 'oauth_not_allowed_for_organization';
    writeAuthError(root, 'bill', billError);
    writeAuthError(root, 'org', orgError);

    let result = run(['accounts', '--cached', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    let rows = JSON.parse(result.stdout).accounts;
    assert.deepEqual(rows.map(row => [row.name, row.status]), [['good', 'standby'], ['bill', 'billing'], ['org', 'billing']]);
    assert.equal(rows[1].auth_error, billError);
    assert.equal(rows[2].auth_error, orgError);

    result = run(['accounts', '--cached'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /bill!.*billing/);
    assert.match(result.stdout, /settings\/billing/);

    result = run(['dashboard', '--once', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    rows = JSON.parse(result.stdout).accounts;
    assert.deepEqual(rows.map(row => [row.name, row.status]), [['good', 'standby'], ['bill', 'billing'], ['org', 'billing']]);
    assert.equal(rows[1].auth_error, billError);

    // usage: a 200 from /api/oauth/usage must not erase the billing record.
    result = run(['usage', '--json'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    rows = JSON.parse(result.stdout);
    const good = rows.find(row => row.name === 'good');
    const bill = rows.find(row => row.name === 'bill');
    for (const key of ['name', 'ok', 'usage', 'status', 'auth_error', 'cooldown_until', 'cooldown_reason', 'stale', 'plan', 'active']) {
      assert.ok(key in bill, `usage --json entry lacks ${key}`);
    }
    assert.equal(good.ok, true);
    assert.equal(good.status, 'standby');
    assert.equal(good.auth_error, null);
    assert.equal(good.error, undefined);
    assert.equal(bill.ok, true);
    assert.equal(bill.usage.five_hour, 12);
    assert.equal(bill.status, 'billing');
    assert.equal(bill.auth_error, billError);
    assert.equal(rows.find(row => row.name === 'org').status, 'billing');
    assert.ok(existsSync(join(root, 'usage', 'bill.auth-error.json')), 'billing auth-error must survive usage 200');
    assert.ok(existsSync(join(root, 'usage', 'org.auth-error.json')));

    result = run(['doctor', '--json'], env);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    const doctorBill = report.accounts.find(item => item.name === 'bill');
    assert.deepEqual({ ...doctorBill.authError, at: null },
      { error: billError, at: null, kind: 'billing', onHold: false, billing: true, suspended: false });
    assert.ok(report.issues.some(issue => /bill .*past due.*settings\/billing.*login bill/.test(issue)), JSON.stringify(report.issues));
    result = run(['doctor'], env);
    assert.match(result.stdout, /\[bill\].*billing/);
    assert.match(result.stdout, /auth: billing past due — /);

    // login clears the billing flag.
    result = run(['login', 'bill'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(!existsSync(join(root, 'usage', 'bill.auth-error.json')));
    rows = JSON.parse(run(['accounts', '--cached', '--json'], env).stdout).accounts;
    assert.equal(rows.find(row => row.name === 'bill').status, 'standby');

    // In-session switch warns about billing.
    const hookEnv = { ...env, CLAUDE_CONFIG_DIR: join(root, 'accounts', 'good') };
    const reason = JSON.parse(runSession('/roster switch org', hookEnv).stdout).reason;
    assert.match(reason, /Warning: org has a past-due payment/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('headless run: transcript 403 billing error without StopFailure records auth-error and fails over', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    writeFreshUsage(root, 'a', 5);
    writeFreshUsage(root, 'b', 60);
    const result = run(['run', '-p', 'hello'], { ...env, FAKE_MODE: 'billing-transcript', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=a '), lines.join('\n'));
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected failover to b; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    const recorded = JSON.parse(readFileSync(join(root, 'usage', 'a.auth-error.json'), 'utf8'));
    assert.match(recorded.error, /billing_past_due \(403\): payment is past due \[oauth_not_allowed_for_organization\]/);
    const rows = JSON.parse(run(['accounts', '--cached', '--json'], env).stdout).accounts;
    assert.equal(rows.find(row => row.name === 'a').status, 'billing');
    assert.match(result.stderr + result.stdout, /payment past due \(403\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suspended (disabled/banned) auth errors are classified everywhere and survive a 200 usage refresh', () => {
  const { dir, env } = makeEnv();
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'security'), '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
  const curl = join(bin, 'curl');
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args[args.length - 1];
const headers = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-H' && String(args[i + 1]).startsWith('@')) headers.push(fs.readFileSync(String(args[i + 1]).slice(1), 'utf8'));
}
if (url.endsWith('/api/oauth/usage') && headers.join('\\n').includes('Bearer ok-access')) {
  process.stdout.write(JSON.stringify({
    five_hour: { utilization: 12, resets_at: '2026-12-20T12:00:00Z' },
    seven_day: { utilization: 34, resets_at: '2026-12-25T12:00:00Z' },
  }) + '\\n200');
} else if (url.endsWith('/api/oauth/usage')) {
  process.stdout.write('{"error":"unauthorized"}\\n401');
} else process.exit(4);
`, { mode: 0o755 });
  chmodSync(curl, 0o755);
  try {
    env.PATH = `${bin}:${env.PATH}`;
    const root = env.CLAUDE_ROSTER_ROOT;
    for (const who of ['good', 'ban', 'org']) {
      assert.equal(run(['login'], { ...env, FAKE_EMAIL: `${who}@example.com` }).status, 0);
      const oauth = JSON.stringify({ claudeAiOauth: { accessToken: 'ok-access', refreshToken: 'ok-refresh', expiresAt: Date.now() + 3600_000 } });
      writeFileSync(join(root, 'accounts', who, '.credentials.json'), oauth);
      writeFileSync(join(root, 'accounts', who, '.claude-roster-oauth.json'), oauth);
    }
    const banError = 'HTTP 403: {"error":{"type":"account_disabled"}}';
    // Suspended wins over billing when both patterns appear.
    const orgError = 'organization_suspended (oauth_not_allowed_for_organization)';
    writeAuthError(root, 'ban', banError);
    writeAuthError(root, 'org', orgError);
    const expected = [['good', 'standby'], ['ban', 'suspended'], ['org', 'suspended']];

    let result = run(['accounts', '--cached', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    let rows = JSON.parse(result.stdout).accounts;
    assert.deepEqual(rows.map(row => [row.name, row.status]), expected);
    assert.equal(rows[1].auth_error, banError);
    assert.equal(rows[2].auth_error, orgError);

    result = run(['accounts', '--cached'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ban!.*suspended/);
    assert.match(result.stdout, /! suspended: ban, org — account disabled\/banned; verify at https:\/\/claude\.ai .*remove <account>/);

    result = run(['dashboard', '--once', '--json'], env);
    assert.equal(result.status, 0, result.stderr);
    rows = JSON.parse(result.stdout).accounts;
    assert.deepEqual(rows.map(row => [row.name, row.status]), expected);
    result = run(['dashboard', '--once'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /suspended = account disabled\/banned/);
    assert.match(result.stdout, /billing \/ suspended \/ on hold \/ re-login/);

    // usage: a 200 from /api/oauth/usage must not erase the suspended record.
    result = run(['usage', '--json'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    rows = JSON.parse(result.stdout);
    const ban = rows.find(row => row.name === 'ban');
    assert.equal(ban.ok, true);
    assert.equal(ban.usage.five_hour, 12);
    assert.equal(ban.status, 'suspended');
    assert.equal(ban.auth_error, banError);
    assert.equal(rows.find(row => row.name === 'org').status, 'suspended');
    assert.equal(rows.find(row => row.name === 'good').status, 'standby');
    assert.ok(existsSync(join(root, 'usage', 'ban.auth-error.json')), 'suspended auth-error must survive usage 200');
    assert.ok(existsSync(join(root, 'usage', 'org.auth-error.json')));

    result = run(['doctor', '--json'], env);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    const doctorBan = report.accounts.find(item => item.name === 'ban');
    assert.deepEqual({ ...doctorBan.authError, at: null },
      { error: banError, at: null, kind: 'suspended', onHold: false, billing: false, suspended: true });
    assert.equal(report.accounts.find(item => item.name === 'good').authError, null);
    assert.ok(report.issues.some(issue => /ban appears suspended\/disabled: verify at https:\/\/claude\.ai .*remove ban/.test(issue)), JSON.stringify(report.issues));
    result = run(['doctor'], env);
    assert.match(result.stdout, /\[ban\].*suspended/);
    assert.match(result.stdout, /auth: account disabled\/suspended — /);

    // In-session switch warns about the suspended target.
    const hookEnv = { ...env, CLAUDE_CONFIG_DIR: join(root, 'accounts', 'good') };
    const reason = JSON.parse(runSession('/roster switch ban', hookEnv).stdout).reason;
    assert.match(reason, /Warning: ban appears suspended\/disabled/);
    assert.match(reason, /https:\/\/claude\.ai/);
    assert.match(reason, /claude-roster remove ban/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selection skips a suspended account and fails fast when all are unrecoverable', { skip: process.platform === 'win32' }, () => {
  const { dir, env, fake } = makeFailoverEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    writeFreshUsage(root, 'a', 5);
    writeFreshUsage(root, 'b', 60);
    writeAuthError(root, 'a', 'account_disabled');
    let result = run(['run'], { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=b '), `expected b when a is suspended; got ${lines.join('\n')}`);
    assert.ok(!lines.some(line => line.startsWith('ACCOUNT=a ')), lines.join('\n'));
    const events = readFileSync(join(root, 'logs', 'pool.log'), 'utf8');
    assert.match(events, /accounts_skipped.*a:suspended/);

    rmSync(env.FAKE_LOG, { force: true });
    writeAuthError(root, 'b', 'organization_suspended');
    const started = Date.now();
    result = spawnSync(process.execPath, [cli, 'run'], {
      env: { ...env, FAKE_MODE: 'noop', CLAUDE_ROSTER_CLAUDE_BIN: fake }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.signal, null, 'supervisor hung instead of failing fast');
    assert.notEqual(result.status, 0, result.stderr + result.stdout);
    assert.ok(Date.now() - started < 30000);
    const output = result.stderr + result.stdout;
    assert.match(output, /a: account suspended\/disabled — account_disabled/);
    assert.match(output, /b: account suspended\/disabled — organization_suspended/);
    assert.match(output, /verify at https:\/\/claude\.ai/);
    assert.ok(!existsSync(env.FAKE_LOG), 'no account should have been launched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('headless run: transcript account_suspended error without StopFailure records auth-error and fails over', { skip: process.platform === 'win32' }, () => {
  const { dir, env, transcript, fake } = makeFailoverEnv();
  try {
    const root = env.CLAUDE_ROSTER_ROOT;
    writeFreshUsage(root, 'a', 5);
    writeFreshUsage(root, 'b', 60);
    const result = run(['run', '-p', 'hello'], { ...env, FAKE_MODE: 'suspended-transcript', CLAUDE_ROSTER_CLAUDE_BIN: fake });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const lines = readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
    assert.ok(lines[0].startsWith('ACCOUNT=a '), lines.join('\n'));
    const bLine = lines.find(line => line.startsWith('ACCOUNT=b '));
    assert.ok(bLine, `expected failover to b; got:\n${lines.join('\n')}`);
    assert.ok(bLine.includes(`--resume","${transcript}`), bLine);
    const recorded = JSON.parse(readFileSync(join(root, 'usage', 'a.auth-error.json'), 'utf8'));
    assert.equal(recorded.error, 'account_suspended: account_suspended');
    const rows = JSON.parse(run(['accounts', '--cached', '--json'], env).stdout).accounts;
    assert.equal(rows.find(row => row.name === 'a').status, 'suspended');
    assert.match(result.stderr + result.stdout, /Account a: suspended\/disabled .*https:\/\/claude\.ai/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
