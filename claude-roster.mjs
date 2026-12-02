#!/usr/bin/env node
// claude-roster — multi-account supervisor for Claude Code official subscriptions.
//
// Claude Code owns every OAuth login. This tool keeps one CLAUDE_CONFIG_DIR per
// account, picks a usable account, and fails over at turn boundaries by resuming
// the exact transcript path reported by Claude Code's hooks.
//
// Commands: login | accounts | status | sessions | adopt | doctor | log | run (default)
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, cpSync, createReadStream, existsSync,
  mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface as createReadline } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const self = fileURLToPath(import.meta.url);
const root = resolve(process.env.CLAUDE_ROSTER_ROOT || join(homedir(), '.claude-roster'));
const defaultWrapper = join(here, 'claude-official.sh');
const wrapper = process.env.CLAUDE_ROSTER_WRAPPER
  ? resolve(process.env.CLAUDE_ROSTER_WRAPPER)
  : (existsSync(defaultWrapper) ? defaultWrapper : null);
const hasWrapper = !!wrapper && existsSync(wrapper);
const isWin = process.platform === 'win32';
const claudeBin = process.env.CLAUDE_ROSTER_CLAUDE_BIN || (isWin ? 'claude.cmd' : 'claude');
const hook = join(here, 'claude-roster-hook.mjs');
const statusline = join(here, 'claude-roster-statusline.mjs');
const legacyHooks = new Set([join(here, 'claude-roster-hook.sh')]);
const legacyStatusline = join(here, 'claude-roster-statusline.py');

// Installed hooks must not point into an npx cache or a versioned Node prefix:
// those paths disappear after `npm cache clean`, a version bump, or an nvm
// switch, which would silently disable failover. Keep stable copies under the
// state root and reference those instead.
const runtimeRoot = join(root, 'runtime');
let runtimeReady = null;
function runtimePaths() {
  if (runtimeReady) return runtimeReady;
  const files = [
    [hook, join(runtimeRoot, basename(hook))],
    [statusline, join(runtimeRoot, basename(statusline))],
    [self, join(runtimeRoot, basename(self))],
  ];
  try {
    ensureDir(runtimeRoot);
    for (const [src, dst] of files) {
      let same = false;
      try { same = readFileSync(src).equals(readFileSync(dst)); } catch { /* missing */ }
      if (same) continue;
      const tmp = `${dst}.tmp-${process.pid}`;
      try {
        copyFileSync(src, tmp);
        chmodSync(tmp, 0o755);
        renameSync(tmp, dst);
      } catch (error) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw error;
      }
    }
    runtimeReady = { hook: files[0][1], statusline: files[1][1], self: files[2][1] };
  } catch {
    runtimeReady = { hook, statusline, self };
  }
  return runtimeReady;
}

function scriptCommand(script, args, timeout) {
  const spec = isWin
    ? { command: process.execPath, args: [script, ...args] }
    : { command: script, args };
  return { type: 'command', ...spec, timeout };
}

function hookScript(h) {
  if (!h) return null;
  const command = String(h.command || '');
  // An interpreter (node/claude) keeps the script in args[0]; a direct script
  // path is the command itself. This also recognises hooks written by an older
  // Node version after nvm switches.
  if (!command || /(^|[\\/])node(\.exe)?$/i.test(command)) return h.args?.[0] || null;
  return command;
}

const accountsFile = join(root, 'accounts.json');
const stateFile = join(root, 'state.json');
const stateLock = join(root, '.state.lock');
const lastSessionFile = join(root, 'last-session.json');
const accountsInfoFile = join(root, 'accounts-info.json');
const lastSessionDir = join(root, 'last-session');
const usageDir = join(root, 'usage');
const logDir = join(root, 'logs');
const logFile = join(logDir, 'pool.log');
const commandNames = new Set(['login', 'accounts', 'limits', 'status', 'usage', 'run', 'sessions', 'panes', 'adopt', 'doctor', 'prepare', 'dashboard', 'stats', 'log', 'session', 'help', '--help']);
const sessionHookMode = process.argv[2] === '__session-hook';
const cmd = sessionHookMode ? '__session-hook' : (commandNames.has(process.argv[2]) ? process.argv[2] : 'run');
const forwardedArgs = cmd === 'run' && process.argv[2] === 'run' ? process.argv.slice(3) : process.argv.slice(2);
if (!sessionHookMode && ['setup', 'add'].includes(process.argv[2])) {
  console.error(`claude-roster: '${process.argv[2]}' was removed. Run 'claude-roster login' — the account is named after your email prefix.`);
  process.exit(1);
}
if (!sessionHookMode && process.argv[2] === 'list') {
  console.error("claude-roster: 'list' was removed. Run 'claude-roster accounts'.");
  process.exit(1);
}

// User-facing name. The file keeps its historical name for hooks and active
// sessions, but every command/help line should say claude-roster.
const prog = 'claude-roster';
const lang = (() => {
  const explicit = String(process.env.CLAUDE_ROSTER_LANG || '').toLowerCase();
  if (explicit.startsWith('zh')) return 'zh';
  if (explicit.startsWith('en')) return 'en';
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
  return String(locale).toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (en, zh) => lang === 'zh' ? zh : en;

// ------------------------------------------------------- in-session commands

// Hidden `__session-hook` mode. Claude Code runs this as UserPromptSubmit:
// a /roster prompt is answered here and blocked, so it never reaches the model.
function runSessionHook() {
  let raw = '';
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    let event = {};
    try { event = JSON.parse(raw || '{}'); } catch { return; }
    const prompt = String(event.prompt || '').trim();
    let parts = null;
    const long = /^\/(?:claude-roster|roster)(?:\s+([\s\S]*))?$/.exec(prompt);
    if (long) {
      parts = (long[1] || '').trim().split(/\s+/).filter(Boolean);
    } else {
      const match = /^\/(?:claude-roster|roster)-(status|limits|usage|dashboard|stats|doctor|fix|switch|accounts|login)(?:\s+(.*))?$/.exec(prompt);
      if (!match) return;
      parts = [match[1], ...(match[2] || '').trim().split(/\s+/).filter(Boolean)];
    }

    // Claude Code paints a blocked prompt in its warning color. In the
    // interactive CLI, repaint plain text in a neutral base color and let the
    // CLI color usage bars / percentages / status tags themselves.
    const mode = String(process.env.CLAUDE_ROSTER_BLOCK_COLOR || 'gray').toLowerCase();
    const palette = { cyan: '36', blue: '38;5;75', green: '32', gray: '90' };
    const colorOn = process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' &&
      !process.env.NO_COLOR && !!palette[mode];
    const block = reason => {
      const raw = String(reason || '').trim() || '(no output)';
      // Claude Code does not label which hook spoke. Add our own small marker
      // above the body (unless the CLI output already carries its own title).
      const labelText = 'claude-roster';
      const label = colorOn
        ? `\x1b[1;${palette[mode]}m${labelText}\x1b[0m\x1b[${palette[mode]}m`
        : labelText;
      const body = raw.startsWith('claude-roster') || raw.startsWith(prog) ? raw : `${label}\n${raw}`;
      const text = colorOn ? `\x1b[${palette[mode]}m${body}\x1b[0m` : body;
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: text,
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
      }) + '\n');
    };
    const runCli = (args, timeout = 60_000) => {
      const result = spawnSync(process.execPath, [self, ...args], {
        encoding: 'utf8',
        timeout,
        env: {
          ...process.env,
          ...(colorOn
            ? { CLAUDE_ROSTER_COLOR: 'always', CLAUDE_ROSTER_COLOR_BASE: palette[mode] }
            : { CLAUDE_ROSTER_COLOR: '0', NO_COLOR: '1' }),
        },
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      return output || `exit ${result.status ?? 'unknown'}`;
    };

    const bare = parts.length === 0;
    const sub = (parts.shift() || (bare ? 'status' : 'help')).toLowerCase();
    const configDir = process.env.CLAUDE_CONFIG_DIR || '';
    const account = process.env.CLAUDE_ROSTER_ACCOUNT_NAME ||
      (/[\\/]accounts[\\/]([^\\/]+)$/.exec(configDir)?.[1] || '');

    if (sub === 'help') {
      const help = t(
`claude-roster in-session commands
  /roster status                 account / plan / 5h / 7d / cooldown
  /roster limits                 quota table
  /roster usage                  refresh stale usage, then show status
  /roster dashboard              one-shot quota dashboard
  /roster stats [days]           token telemetry (default 7 days)
  /roster doctor                 health check
  /roster fix                    doctor --fix (hooks/statusline/trust)
  /roster accounts               account list
  /roster login <account>        re-authenticate an account; returns URL
  /roster login code [acct] <c>  submit the pasted OAuth code
  /roster switch <account>       print the exact /exit + resume command
Short aliases: /roster-status, /roster-limits, /roster-usage, /roster-dashboard,
               /roster-stats, /roster-doctor, /roster-fix, /roster-login,
               /roster-switch <account>`,
`claude-roster 会话内命令
  /roster status                 账号 / 等级 / 5h / 7d / 冷却
  /roster limits                 配额表
  /roster usage                  刷新过期用量后显示状态
  /roster dashboard              一次性配额看板
  /roster stats [天数]           token 统计（默认 7 天）
  /roster doctor                 健康检查
  /roster fix                    自动修复 hooks/statusline/trust
  /roster accounts               账号列表
  /roster login <账号>           重新登录已有账号，返回 URL（不自动开浏览器）
  /roster login code [账号] <c>  提交手动粘贴的 OAuth code
  /roster switch <账号>          打印 /exit + resume 命令
短别名：/roster-status、/roster-limits、/roster-usage、/roster-dashboard、
        /roster-stats、/roster-doctor、/roster-fix、/roster-login、
        /roster-switch <账号>`);
      if (parts.includes('--all')) { block(help); return; }
      block(t(`claude-roster in-session
  /roster              accounts + quota overview
  /roster accounts     all accounts and quota
  /roster switch X     continue this conversation on X
  /roster help --all   advanced commands`, `claude-roster 会话内
  /roster              账号 + 额度概览
  /roster accounts     所有账号和额度
  /roster switch 账号  把当前对话切到该账号
  /roster help --all   高级命令`));
      return;
    }
    if (sub === 'status') { block(runCli(['status', '--brief', '--cached'])); return; }
    if (sub === 'limits') { block(runCli(['limits', '--cached'])); return; }
    if (sub === 'dashboard') { block(runCli(['dashboard', '--once'])); return; }
    if (sub === 'usage') {
      // Refresh every stale account, not only leased ones: /roster usage is an
      // explicit request, and an idle account may have no live lease.
      runCli(['usage', '--quiet', '--max-age', '300'], 180_000);
      block(runCli(['status', '--brief', '--cached']));
      return;
    }
    if (sub === 'stats') {
      const days = /^\d+$/.test(parts[0] || '') ? parts[0] : '7';
      block(runCli(['stats', '--days', days]));
      return;
    }
    if (sub === 'doctor') { block(runCli(['doctor'], 120_000)); return; }
    if (sub === 'fix') { block(runCli(['doctor', '--fix'], 120_000)); return; }
    if (sub === 'accounts') { block(runCli(['accounts'])); return; }
    if (sub === 'login') {
      if (parts[0] === 'code') {
        const rest = parts.slice(1);
        let targetName = null;
        let code = '';
        if (rest.length >= 2) {
          const candidate = resolveAccount(rest[0], configuredAccounts());
          if (candidate) { targetName = candidate; code = rest.slice(1).join(''); }
        }
        if (!targetName) {
          const latest = latestLoginState();
          if (latest) { targetName = latest.account; code = rest.join(''); }
        }
        if (!targetName) {
          block(t('No active login. Start one with /roster login <account>.', '没有正在进行的登录。先运行 /roster login <账号>。'));
          return;
        }
        if (!code) {
          block(t('Usage: /roster login code [account] <code>', '用法：/roster login code [账号] <code>'));
          return;
        }
        const result = submitLoginCode(targetName, code);
        block(result.ok
          ? t(`Code submitted for ${accountAlias(targetName)}. Wait a moment, then run /roster status.`, `已提交 ${accountAlias(targetName)} 的授权 code。稍等后运行 /roster status。`)
          : t(`Could not submit code: ${result.error}`, `无法提交 code：${result.error}`));
        return;
      }
      const target = parts[0];
      if (!target) {
        block(t('Usage: /roster login <account>  (or /roster login code [account] <code>). To add a new account, run claude-roster login in a terminal.', '用法：/roster login <账号>（或 /roster login code [账号] <code>）。添加新账号请在终端运行 claude-roster login。'));
        return;
      }
      const name = resolveAccount(target, configuredAccounts());
      if (!name) {
        block(t(`Unknown account: ${target}\nUse /roster accounts to see accounts.`, `未知账号：${target}\n用 /roster accounts 查看账号。`));
        return;
      }
      const labelName = accountAlias(name);
      const logFile = loginLogFile(name);
      const fifo = loginFifo(name);
      let fifoReady = false;
      try {
        ensureDir(logDir);
        rmSync(fifo, { force: true });
        execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
        try { chmodSync(fifo, 0o600); } catch { /* ignore */ }
        writeJsonAtomic(loginStateFile(name), { account: name, fifo, log: logFile, at: Date.now() });
        fifoReady = true;
      } catch { fifoReady = false; }
      try {
        writeFileSync(logFile, '', { mode: 0o600 });
        try { chmodSync(logFile, 0o600); } catch { /* Windows */ }
        const fd = openSync(logFile, 'a');
        const child = spawn(process.execPath, [self, 'login', name], {
          detached: true,
          stdio: ['ignore', fd, fd],
          env: {
            ...process.env,
            CLAUDE_ROSTER_LOGIN_BACKGROUND: '1',
            ...(fifoReady
              ? {
                CLAUDE_ROSTER_LOGIN_FIFO: fifo,
                CLAUDE_ROSTER_LOGIN_STATE: loginStateFile(name),
              }
              : {}),
          },
        });
        child.unref();
        closeSync(fd);
      } catch (error) {
        block(t(`Could not start login for ${labelName}: ${error.message}`, `无法启动 ${labelName} 的登录：${error.message}`));
        return;
      }
      // Give the official `claude auth login` a moment to print its URL. The
      // child keeps running after this hook returns; the browser callback
      // writes the new credentials without another model turn.
      setTimeout(() => {
        let log = '';
        try { log = readFileSync(logFile, 'utf8'); } catch { /* ignore */ }
        const url = (log.match(/https:\/\/[^\s"'<>]+/g) || [])
          .find(value => value.includes('oauth/authorize')) || '';
        const head = t(`Login started for ${labelName}.`, `已开始登录 ${labelName}。`);
        const tail = url
          ? t(
`The browser was not opened for you. Open this URL in the browser/profile you want:
${url}
Then run /roster status or /roster usage.`,
`没有自动打开浏览器。请在你想用的浏览器/账号里打开：
${url}
完成后运行 /roster status 或 /roster usage。`)
          : t(
`The browser was not opened for you. Open the URL printed in the log, then run /roster status or /roster usage.
Log: ${logFile}`,
`没有自动打开浏览器。请打开日志里的 URL，然后运行 /roster status 或 /roster usage。
日志：${logFile}`);
        const codeHint = fifoReady
          ? t(
`If the browser cannot call back, paste the code here:
/roster login code ${labelName} <code>`,
`如果浏览器无法回调，把 code 贴回这里：
/roster login code ${labelName} <code>`)
          : '';
        block(`${head}\n${tail}${codeHint ? `\n${codeHint}` : ''}`);
      }, 1500);
      return;
    }
    if (sub === 'switch') {
      const target = parts[0];
      if (!target) { block(t('Usage: /roster switch <account>', '用法：/roster switch <账号>')); return; }
      if (target === account) { block(t(`Already using ${target}.`, `当前就是 ${target}。`)); return; }
      const transcript = event.transcript_path || '(current transcript)';
      block(t(
`To switch now:
  1. /exit
  2. ${prog} --account ${target} --resume ${transcript}

The same conversation continues from the exact transcript.`,
`现在切到 ${target}：
  1. /exit
  2. ${prog} --account ${target} --resume ${transcript}

同一个会话会从准确的 transcript 继续。`));
      return;
    }
    block(t(`Unknown /roster command: ${sub}\nType /roster for help.`, `未知 /roster 命令：${sub}\n输入 /roster 查看帮助。`));
  });
}

// ---------------------------------------------------------------- utilities

function fail(message) { console.error(`${prog}: ${message}`); process.exit(1); }
function note(message) { console.error(`${prog}: ${message}`); }
function ensureDir(path, mode = 0o700) { mkdirSync(path, { recursive: true, mode }); }
function ensureLauncher() {
  if (hasWrapper) return;
  try { execFileSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 10000, shell: isWin }); }
  catch { fail(t(`Cannot find Claude Code: ${claudeBin} (set CLAUDE_ROSTER_CLAUDE_BIN to override)`, `找不到 Claude Code: ${claudeBin}（可用 CLAUDE_ROSTER_CLAUDE_BIN 指定）`)); }
}
function spawnAccount(name, args, options = {}) {
  const { stdio = 'inherit', env = {}, cwd = root, useWrapper = true } = options;
  const base = {
    ...process.env,
    CLAUDE_CONFIG_DIR: profile(name),
    CC_OFFICIAL_CONFIG_DIR: profile(name),
    CLAUDE_ROSTER_INNER: '1',
    ...env,
  };
  return hasWrapper && useWrapper
    ? spawn('/bin/bash', [wrapper, ...args], { stdio, cwd, env: base })
    : spawn(claudeBin, args, { stdio, cwd, env: base, shell: isWin });
}
function configuredAccounts() {
  try {
    const names = JSON.parse(readFileSync(accountsFile, 'utf8'));
    return Array.isArray(names) ? names : [];
  } catch { return []; }
}
function accounts() {
  const names = configuredAccounts();
  if (!names.length) fail(t(`No accounts yet. Run ${prog} login.`, `还没有账号。运行 ${prog} login。`));
  return names;
}
function profile(name) { return join(root, 'accounts', name); }
function accountAlias(name) {
  const meta = readAccountsInfo()[name] || {};
  return meta.prefix || meta.email || name;
}
function emailPrefix(email) {
  const local = String(email || '').split('@')[0];
  const name = local.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return name || 'account';
}
function freeAccountName(base) {
  const names = configuredAccounts();
  if (!names.includes(base) && !existsSync(profile(base))) return base;
  let n = 2;
  while (names.includes(`${base}-${n}`) || existsSync(profile(`${base}-${n}`))) n++;
  return `${base}-${n}`;
}
async function finalizeNewAccount(pending) {
  const status = await readAuthStatus(pending);
  const email = status?.email || '';
  if (!status?.loggedIn || !email) {
    rmSync(profile(pending), { recursive: true, force: true });
    console.error(t('Login ended without an account email; nothing was saved.', '登录结束但未读取到账号邮箱，未保存。'));
    process.exitCode = 1;
    return;
  }
  const name = freeAccountName(emailPrefix(email));
  renameSync(profile(pending), profile(name));
  const names = configuredAccounts();
  if (!names.includes(name)) {
    names.push(name);
    writePrivate(accountsFile, JSON.stringify(names, null, 2) + '\n');
  }
  installHook(name);
  await rememberAccount(name, status);
  console.log(t(`Signed in ${name} — ${email}`, `已登录 ${name} — ${email}`));
}
function resolveAccount(input, names = configuredAccounts()) {
  if (!input) return null;
  if (names.includes(input)) return input;
  const key = String(input).toLowerCase();
  const info = readAccountsInfo();
  return names.find(name => {
    const meta = info[name] || {};
    return [meta.prefix, meta.email].filter(Boolean)
      .some(value => String(value).toLowerCase() === key);
  }) || null;
}
function writePrivate(path, content) {
  writeFileSync(path, content, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows */ }
}
function readJson(path, fallback = null) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } }
function writeJsonAtomic(path, value) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
  renameSync(tmp, path);
}
function readAccountsInfo() { return readJson(accountsInfoFile, {}) || {}; }
async function rememberAccount(name, status) {
  if (!status) return;
  await withStateLock(() => {
    const info = readAccountsInfo();
    const previous = info[name] || {};
    const email = status.email || previous.email || '';
    const planRaw = status.planTier || status.subscriptionType || previous.plan || '';
    info[name] = {
      email,
      prefix: email ? email.split('@')[0] : (previous.prefix || ''),
      plan: planRaw,
      planLabel: planLabel(planRaw),
      loggedIn: status.loggedIn === true,
      updated_at: Date.now(),
    };
    writeJsonAtomic(accountsInfoFile, info);
  }).catch(() => {});
}
function humanSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}
function isoTime(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function planLabel(raw) {
  if (!raw) return t('Unknown', '未知');
  const text = String(raw);
  const match = text.toLowerCase().match(/(pro|max|ultra)(?:[_\-\s]?(\d+)\s*x)?/);
  if (!match) return text;
  const base = match[1][0].toUpperCase() + match[1].slice(1);
  return match[2] ? `${base} ${match[2]}x` : base;
}

// ---------------------------------------------------------------- logging

function logEvent(event) {
  try {
    ensureDir(logDir);
    const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...event }) + '\n';
    if (existsSync(logFile) && statSync(logFile).size > 2 * 1024 * 1024) {
      renameSync(logFile, `${logFile}.1`);
    }
    writeFileSync(logFile, line, { flag: 'a', mode: 0o600 });
  } catch { /* logging must never break the supervisor */ }
}

// ---------------------------------------------------------------- state (cooldowns, leases)

function emptyState() { return { version: 1, accounts: {} }; }
function readState() {
  const state = readJson(stateFile, null);
  if (!state || typeof state !== 'object' || !state.accounts) return emptyState();
  return state;
}
function writeState(state) { writeJsonAtomic(stateFile, state); }

async function withStateLock(fn) {
  ensureDir(root);
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(stateLock, 'wx', 0o600);
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const st = statSync(stateLock);
        if (Date.now() - st.mtimeMs > 10_000) { rmSync(stateLock, { force: true }); continue; }
      } catch { /* lock vanished */ }
      if (Date.now() - started > 3000) throw new Error('state lock timeout');
      await new Promise(r => setTimeout(r, 50));
    }
  }
  try { return await fn(); }
  finally { rmSync(stateLock, { force: true }); }
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function leaseAlive(lease, selfPid = process.pid) {
  if (!lease) return false;
  const fresh = Date.now() - Number(lease.heartbeat || 0) < 120_000;
  if (!fresh || lease.pid === selfPid) return false;
  // A lease from another host cannot be checked with kill(pid, 0); trust its heartbeat.
  if (!lease.host || lease.host !== hostname()) return true;
  return isPidAlive(lease.pid);
}
async function acquireLease(name) {
  await withStateLock(() => {
    const state = readState();
    state.accounts[name] ??= {};
    state.accounts[name].lease = { host: hostname(), pid: process.pid, started_at: Date.now(), heartbeat: Date.now() };
    state.accounts[name].last_used_at = Date.now();
    writeState(state);
  }).catch(error => note(t(`Cannot write lease (${error.message}); continuing`, `无法写入 lease（${error.message}），继续运行`)));
}
async function heartbeatLease(name) {
  await withStateLock(() => {
    const state = readState();
    if (!state.accounts[name]?.lease) return;
    state.accounts[name].lease.heartbeat = Date.now();
    writeState(state);
  }).catch(() => {});
}
function ownsLease(lease) {
  return lease && lease.pid === process.pid && (!lease.host || lease.host === hostname());
}
async function releaseLease(name) {
  if (!name) return;
  await withStateLock(() => {
    const state = readState();
    if (ownsLease(state.accounts[name]?.lease)) {
      delete state.accounts[name].lease;
      writeState(state);
    }
  }).catch(() => {});
}
function releaseLeaseSync(name) {
  if (!name) return;
  try {
    const state = readState();
    if (ownsLease(state.accounts[name]?.lease)) {
      delete state.accounts[name].lease;
      writeState(state);
    }
  } catch { /* best effort on exit */ }
}
async function setCooldown(name, until, reason) {
  await withStateLock(() => {
    const state = readState();
    state.accounts[name] ??= {};
    state.accounts[name].cooldown_until = until;
    state.accounts[name].cooldown_reason = reason || 'unknown';
    writeState(state);
  }).catch(error => note(t(`Cannot write cooldown (${error.message})`, `无法写入 cooldown（${error.message}）`)));
  logEvent({ event: 'cooldown', account: name, until, reason });
}

// ---------------------------------------------------------------- usage cache

function usageFile(name) { return join(usageDir, `${name}.json`); }
function readUsage(name, options = {}) {
  const usage = readJson(usageFile(name), null);
  if (!usage) return null;
  if (Number(usage.updated_at) && Date.now() - Number(usage.updated_at) > 24 * 3600 * 1000 &&
      !options.allowStale) return null;
  return usage;
}
function usageAge(usage) {
  const stamp = Number(usage?.updated_at || 0);
  if (!stamp) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - stamp) / 60000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}
function statusUsage(name) {
  const problem = authError(name);
  const fresh = readUsage(name);
  if (fresh) return { usage: fresh, stale: false, authError: problem };
  const old = readUsage(name, { allowStale: true });
  return { usage: old || null, stale: !!old, authError: problem };
}
function accountLabel(name, meta, status) {
  return status?.email || meta?.email || meta?.prefix || name;
}
function usageScore(usage) {
  if (!usage) return null;
  const values = [usage.five_hour, usage.seven_day].filter(v => typeof v === 'number' && Number.isFinite(v));
  return values.length ? Math.max(...values) : null;
}
function usageLimited(usage, threshold5, threshold7) {
  if (!usage) return false;
  const now = Date.now() / 1000;
  const five = Number(usage.five_hour);
  const week = Number(usage.seven_day);
  const fiveReset = Number(usage.five_hour_reset_at);
  const weekReset = Number(usage.seven_day_reset_at);
  return (Number.isFinite(five) && five >= threshold5 && (!Number.isFinite(fiveReset) || fiveReset > now)) ||
    (Number.isFinite(week) && week >= threshold7 && (!Number.isFinite(weekReset) || weekReset > now));
}
function usageLabel(usage) {
  if (!usage) return '';
  const parts = [];
  if (typeof usage.five_hour === 'number') parts.push(`5h ${Math.round(usage.five_hour)}%`);
  if (typeof usage.seven_day === 'number') parts.push(`7d ${Math.round(usage.seven_day)}%`);
  return parts.join(' · ');
}
function paint(code, text) {
  const enabled = process.env.CLAUDE_ROSTER_COLOR === 'always' ||
    (process.stdout.isTTY && !process.env.NO_COLOR);
  if (!enabled) return text;
  // Return to the caller's base colour after each reset, so a colored segment
  // inside a hook block does not fall back to Claude Code's warning colour.
  const base = process.env.CLAUDE_ROSTER_COLOR_BASE;
  return `\x1b[${code}m${text}\x1b[0m${base ? `\x1b[${base}m` : ''}`;
}
function usageBar(pct, width = 5) {
  const filled = Math.max(0, Math.min(width, Math.round(pct / 100 * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}
function colorBar(pct, width = 5) {
  const filled = Math.max(0, Math.min(width, Math.round(pct / 100 * width)));
  const full = filled ? paint(usageColor(pct), '█'.repeat(filled)) : '';
  const empty = width > filled ? paint('90', '░'.repeat(width - filled)) : '';
  return full + empty;
}
function usageColor(pct) {
  if (pct >= 90) return '1;31';
  if (pct >= 75) return '31';
  if (pct >= 50) return '33';
  return '32';
}
function resetLabel(epoch) {
  const ts = Number(epoch);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const sec = ts - Math.floor(Date.now() / 1000);
  if (sec <= 0) return 'now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d${Math.floor((sec % 86400) / 3600)}h`;
}
function usageDisplay(usage) {
  if (!usage) return '';
  const parts = [];
  for (const [label, key, resetKey] of [
    ['5h', 'five_hour', 'five_hour_reset_at'],
    ['7d', 'seven_day', 'seven_day_reset_at'],
  ]) {
    const pct = usage[key];
    if (typeof pct !== 'number') continue;
    const reset = resetLabel(usage[resetKey]);
    parts.push(`${label} ${colorBar(pct)} ${paint(usageColor(pct), `${Math.round(pct)}%`)}${reset ? ` ${paint('90', `↻${reset}`)}` : ''}`);
  }
  return parts.join(' · ');
}

// Official usage endpoint, same data Claude Code's /usage uses. The OAuth token
// lives in the macOS Keychain (service suffix = sha256(configDir)[:8]) or in
// <configDir>/.credentials.json on Linux. Access tokens expire after ~8h; when
// they do, refresh them here so a quiet account can still report usage without
// starting a Claude Code session first.
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
let cachedUserAgent = null;

function loginLogFile(name) { return join(logDir, `login-${name}.log`); }
function loginFifo(name) { return join(logDir, `login-${name}.fifo`); }
function loginStateFile(name) { return join(logDir, `login-${name}.json`); }
function latestLoginState() {
  let files = [];
  try { files = readdirSync(logDir).filter(file => /^login-.+\.json$/.test(file)); } catch { return null; }
  const states = files.map(file => readJson(join(logDir, file), null))
    .filter(state => state?.account && Date.now() - Number(state.at || 0) < 15 * 60 * 1000)
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
  return states[0] || null;
}
function submitLoginCode(name, code) {
  const fifo = loginFifo(name);
  if (!existsSync(fifo)) return { ok: false, error: 'no active login' };
  let fd = null;
  try {
    fd = openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    writeSync(fd, `${String(code).replace(/\s+/g, '')}\n`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}
function noBrowserBinDir() {
  // Claude Code shells out to `open` (macOS) or `xdg-open` (Linux) when
  // `claude auth login` starts. Shadow those commands so the URL is printed
  // and the user decides which browser/profile/account to use.
  const dir = join(logDir, 'no-browser-bin');
  ensureDir(dir);
  for (const name of ['open', 'xdg-open', 'sensible-browser', 'www-browser', 'gio', 'browser']) {
    const file = join(dir, name);
    if (existsSync(file)) continue;
    try {
      writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(file, 0o755);
    } catch { /* best effort */ }
  }
  return dir;
}
function keychainService(name) {
  return `Claude Code-credentials-${createHash('sha256').update(profile(name)).digest('hex').slice(0, 8)}`;
}
function fallbackOAuthFile(name) { return join(profile(name), '.claude-roster-oauth.json'); }
function authErrorFile(name) { return join(usageDir, `${name}.auth-error.json`); }
function recordAuthError(name, error) {
  try { writeJsonAtomic(authErrorFile(name), { error: String(error || 'auth failed'), at: Date.now() }); } catch { /* ignore */ }
}
function clearAuthError(name) {
  try { rmSync(authErrorFile(name), { force: true }); } catch { /* ignore */ }
}
function authError(name) {
  const value = readJson(authErrorFile(name), null);
  return value && Date.now() - Number(value.at || 0) < 7 * 86400 * 1000 ? value : null;
}
function readFallbackOAuth(name) {
  const data = readJson(fallbackOAuthFile(name), null);
  return data ? (data.claudeAiOauth || data) : null;
}
function writeFallbackOAuth(name, oauth) {
  try { writeJsonAtomic(fallbackOAuthFile(name), { claudeAiOauth: oauth }); } catch { /* best effort */ }
}
function newerOAuth(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Number(b.expiresAt || 0) > Number(a.expiresAt || 0) ? b : a;
}
function credentialsFor(name) {
  const dir = profile(name);
  let primary = null;
  try {
    if (process.platform === 'darwin') {
      const raw = execFileSync('security', ['find-generic-password', '-s', keychainService(name), '-w'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      }).trim();
      const data = JSON.parse(raw);
      primary = data.claudeAiOauth || data;
    } else {
      const data = readJson(join(dir, '.credentials.json'), null);
      primary = data ? (data.claudeAiOauth || data) : null;
    }
  } catch { /* fall through to the roster-side copy */ }
  return newerOAuth(primary, readFallbackOAuth(name));
}
function saveOAuth(name, oauth) {
  const full = { claudeAiOauth: oauth };
  // Write the roster-side copy first: the refresh token has already been
  // rotated, so it must survive even if the OS credential store fails.
  writeFallbackOAuth(name, oauth);
  let saved = false;
  if (process.platform === 'darwin') {
    try {
      const hex = Buffer.from(JSON.stringify(full)).toString('hex');
      execFileSync('security', [
        'add-generic-password', '-U', '-s', keychainService(name),
        '-a', userInfo().username, '-X', hex,
      ], { stdio: 'ignore', timeout: 5000 });
      saved = true;
    } catch { /* keep the roster-side copy below */ }
  } else {
    try {
      writeJsonAtomic(join(profile(name), '.credentials.json'), full);
      saved = true;
    } catch { /* the roster-side copy above is still usable */ }
  }
  return saved;
}
function claudeUserAgent() {
  if (cachedUserAgent) return cachedUserAgent;
  let version = String(process.env.CLAUDE_ROSTER_CLAUDE_VERSION || '').trim();
  if (!version) {
    try {
      const out = execFileSync(claudeBin, ['--version'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, shell: isWin,
      });
      version = (out.match(/\d+\.\d+\.\d+/) || [''])[0];
    } catch { /* fall back to a recent stable version */ }
  }
  cachedUserAgent = `claude-cli/${version || '2.1.332'} (external, cli)`;
  return cachedUserAgent;
}
function usageProxy() {
  return process.env.CLAUDE_ROSTER_USAGE_PROXY || process.env.CC_OFFICIAL_PROXY ||
    wrapperProxy() || process.env.HTTPS_PROXY || process.env.https_proxy || null;
}
function curlExec(args, options) {
  // Old CentOS images ship a CA bundle that predates the current Anthropic
  // certificate chain (curl exit 60). Retry with a modern Mozilla bundle
  // instead of disabling verification.
  const configured = process.env.CLAUDE_ROSTER_CA_BUNDLE || process.env.CURL_CA_BUNDLE;
  const withCA = (list, ca) => [...list.slice(0, -1), '--cacert', ca, list[list.length - 1]];
  try {
    return execFileSync('curl', configured ? withCA(args, configured) : args, options);
  } catch (error) {
    if (error?.status !== 60) throw error;
    const candidates = [
      '/opt/conda/ssl/cacert.pem',
      '/opt/conda/envs/jupyter/ssl/cacert.pem',
      '/etc/ssl/certs/ca-certificates.crt',
    ];
    for (const ca of candidates) {
      if (!existsSync(ca)) continue;
      try {
        return execFileSync('curl', withCA(args, ca), options);
      } catch (retryError) {
        if (retryError?.status !== 60) throw retryError;
      }
    }
    throw error;
  }
}
function oauthExpired(oauth, skewMs = 60_000) {
  const expires = Number(oauth?.expiresAt);
  return !Number.isFinite(expires) || expires <= Date.now() + skewMs;
}

async function refreshOAuth(name, staleOAuth) {
  const debug = process.env.CLAUDE_ROSTER_DEBUG === '1';
  if (debug) note(`[oauth] ${name}: refresh requested`);
  ensureDir(usageDir);
  const lock = join(usageDir, `${name}.refresh.lock`);
  let locked = false;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
    locked = true;
  } catch {
    // A killed process can leave the lock behind; clear it after a minute.
    try {
      if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { force: true });
    } catch { /* ignore */ }
    // Another roster process is refreshing this account. Wait for it instead
    // of spending the same (rotating) refresh token twice.
    for (let i = 0; i < 24; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const current = credentialsFor(name);
      if (current?.accessToken && !oauthExpired(current, 60_000) &&
          current.accessToken !== staleOAuth?.accessToken) return current;
    }
    return null;
  }
  try {
    // Re-read under the lock: a concurrent process or Claude Code may have
    // rotated the token while we were waiting.
    const current = credentialsFor(name);
    if (current?.accessToken && !oauthExpired(current) &&
        current.accessToken !== staleOAuth?.accessToken) return current;

    const token = current?.refreshToken || staleOAuth?.refreshToken;
    if (!token) return null;
    const scopes = current?.scopes || staleOAuth?.scopes || [];
    const body = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: token,
      client_id: OAUTH_CLIENT_ID,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    });
    const bodyFile = join(tmpdir(), `.claude-roster-refresh-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      writeFileSync(bodyFile, body, { mode: 0o600 });
      const args = [
        '-sS', '-m', '20',
        '-H', 'Content-Type: application/json',
        '-H', `User-Agent: ${claudeUserAgent()}`,
        '-H', 'anthropic-beta: oauth-2025-04-20',
        '-H', 'anthropic-version: 2023-06-01',
        '-H', 'x-app: cli',
        '--data', `@${bodyFile}`,
      ];
      const proxy = usageProxy();
      if (proxy) args.push('--proxy', proxy);
      args.push(OAUTH_TOKEN_URL);
      if (debug) note(`[oauth] ${name}: POST token endpoint proxy=${proxy || '(none)'}`);
      const out = curlExec(args, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024, timeout: 30_000,
      });
      if (debug) {
        const preview = String(out).replace(/("(?:access|refresh)_token"\s*:\s*")[^"]+/g, '$1***');
        note(`[oauth] ${name}: response ${preview.slice(0, 160)}`);
      }
      const data = JSON.parse(out);
      if (!data?.access_token) {
        // Another process (Claude Code, or a roster in another terminal) may
        // have rotated the same token while this request was in flight.
        const after = credentialsFor(name);
        if (after?.accessToken && !oauthExpired(after) &&
            after.accessToken !== staleOAuth?.accessToken) return after;
        if (data?.error && /^(invalid_grant|invalid_token|unauthorized)$/i.test(String(data.error))) {
          recordAuthError(name, data.error_description || data.error);
        }
        return null;
      }
      clearAuthError(name);
      const updated = {
        ...(current || staleOAuth || {}),
        accessToken: data.access_token,
        refreshToken: data.refresh_token || token,
        expiresAt: Date.now() + (Number(data.expires_in) || 8 * 3600) * 1000,
      };
      if (data.refresh_token_expires_in) {
        updated.refreshTokenExpiresAt = Date.now() + Number(data.refresh_token_expires_in) * 1000;
      }
      if (data.scope) updated.scopes = String(data.scope).split(/\s+/).filter(Boolean);
      saveOAuth(name, updated);
      return updated;
    } finally {
      try { rmSync(bodyFile, { force: true }); } catch { /* ignore */ }
    }
  } catch (error) {
    if (debug) note(`[oauth] ${name}: refresh failed: ${error.message}`);
    return null;
  }
  finally { if (locked) { try { rmSync(lock, { force: true }); } catch { /* ignore */ } } }
}

function requestUsage(token, proxy) {
  const header = join(tmpdir(), `.claude-roster-auth-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    writeFileSync(header, [
      `Authorization: Bearer ${token}`,
      `User-Agent: ${claudeUserAgent()}`,
      'anthropic-beta: oauth-2025-04-20',
      'anthropic-version: 2023-06-01',
      'x-app: cli',
      '',
    ].join('\n'), { mode: 0o600 });
    const args = ['-sS', '-m', '12', '-H', `@${header}`, '-w', '\n%{http_code}'];
    if (proxy) args.push('--proxy', proxy);
    args.push('https://api.anthropic.com/api/oauth/usage');
    const out = curlExec(args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024, timeout: 20_000,
    });
    const split = out.lastIndexOf('\n');
    const status = Number(out.slice(split + 1).trim());
    return { status: Number.isFinite(status) ? status : 0, body: out.slice(0, split) };
  } catch { return { status: 0, body: '' }; }
  finally { try { rmSync(header, { force: true }); } catch { /* ignore */ } }
}

async function refreshUsage(name, maxAgeMs = 0) {
  const existing = readUsage(name);
  if (maxAgeMs && existing && Date.now() - Number(existing.updated_at || 0) < maxAgeMs) return true;

  let oauth = credentialsFor(name);
  if (!oauth?.accessToken) return false;
  if (oauthExpired(oauth)) {
    oauth = (await refreshOAuth(name, oauth)) || credentialsFor(name);
    if (!oauth?.accessToken || oauthExpired(oauth)) return false;
  }

  const proxy = usageProxy();
  let result = requestUsage(oauth.accessToken, proxy);
  if (process.env.CLAUDE_ROSTER_DEBUG === '1') {
    note(`[usage] ${name}: status=${result.status} body=${String(result.body).slice(0, 200)}`);
  }
  if (result.status === 401) {
    const refreshed = await refreshOAuth(name, oauth);
    oauth = refreshed || credentialsFor(name);
    if (!oauth?.accessToken) return false;
    result = requestUsage(oauth.accessToken, proxy);
    if (process.env.CLAUDE_ROSTER_DEBUG === '1') {
      note(`[usage] ${name}: retry status=${result.status} body=${String(result.body).slice(0, 200)}`);
    }
  }
  if (result.status !== 200) return false;
  try {
    const data = JSON.parse(result.body);
    if (!data || (!data.five_hour && !data.seven_day)) return false;
    const numOrNull = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const epoch = value => {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    };
    writeJsonAtomic(usageFile(name), {
      five_hour: numOrNull(data.five_hour?.utilization),
      seven_day: numOrNull(data.seven_day?.utilization),
      five_hour_reset_at: epoch(data.five_hour?.resets_at),
      seven_day_reset_at: epoch(data.seven_day?.resets_at),
      updated_at: Date.now(),
      source: 'api',
    });
    clearAuthError(name);
    return true;
  } catch { return false; }
}

async function refreshStaleUsage(names, maxAgeMs = 30 * 60 * 1000) {
  // Sequential on purpose: the usage endpoint rate-limits parallel bursts.
  for (const name of names) {
    const existing = readUsage(name);
    if (existing && Date.now() - Number(existing.updated_at || 0) < maxAgeMs) continue;
    await refreshUsage(name).catch(() => false);
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

// ---------------------------------------------------------------- sessions

function projectHash(cwd) { return cwd.replace(/[^A-Za-z0-9]/g, '-'); }
function configRoots() {
  const roots = [];
  const official = join(homedir(), '.claude-official');
  if (existsSync(official)) roots.push({ label: 'official', dir: official });
  const def = join(homedir(), '.claude');
  if (existsSync(def)) roots.push({ label: 'default', dir: def });
  for (const name of configuredAccounts()) {
    const dir = profile(name);
    if (existsSync(dir)) roots.push({ label: accountAlias(name), name, dir });
  }
  return roots;
}
function readHead(path, bytes = 128 * 1024) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally { closeSync(fd); }
}
function firstUserText(path) {
  const text = readHead(path);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'user' || entry?.message?.role !== 'user') continue;
    const content = entry.message.content;
    let value = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '';
    value = value.replace(/\s+/g, ' ').trim();
    if (value && !value.startsWith('<') && !value.startsWith('Caveat:')) return value.slice(0, 90);
  }
  return '';
}
function readTail(path, bytes = 256 * 1024) {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try { readSync(fd, buffer, 0, length, start); } finally { closeSync(fd); }
    return buffer.toString('utf8');
  } catch { return ''; }
}
function lastAssistantText(path) {
  const lines = readTail(path).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'assistant' || entry?.message?.role !== 'assistant') continue;
    const content = entry.message.content;
    const value = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '';
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned.slice(-120);
  }
  return '';
}
function sessionCwd(path) {
  const text = readHead(path, 64 * 1024);
  for (const line of text.split('\n')) {
    try { const entry = JSON.parse(line); if (entry?.cwd) return entry.cwd; } catch { /* next */ }
  }
  return null;
}
function listJsonlFiles(dir, cutoff = 0) {
  const out = [];
  const walk = current => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      try {
        const st = statSync(path);
        if (st.mtimeMs >= cutoff) out.push({ path, mtime: st.mtimeMs, size: st.size });
      } catch { /* races and unreadable files are non-fatal */ }
    }
  };
  walk(dir);
  return out;
}

function listSessions(cwd, limit = 10) {
  const hash = projectHash(cwd);
  const sessions = [];
  for (const base of configRoots()) {
    const dir = join(base.dir, 'projects', hash);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
      const path = join(dir, file);
      let st;
      try { st = statSync(path); } catch { continue; }
      sessions.push({
        account: base.name || base.label,
        accountLabel: base.label,
        session_id: basename(file, '.jsonl'),
        path,
        mtime: st.mtimeMs,
        size: st.size,
        summary: firstUserText(path),
      });
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return { hash, total: sessions.length, sessions: limit > 0 ? sessions.slice(0, limit) : sessions };
}
function findSessionById(id) {
  const matches = [];
  for (const base of configRoots()) {
    const projects = join(base.dir, 'projects');
    if (!existsSync(projects)) continue;
    for (const project of readdirSync(projects)) {
      const path = join(projects, project, `${id}.jsonl`);
      if (existsSync(path)) matches.push({ account: base.label, path });
    }
  }
  return matches;
}
function readLastSession(account = null) {
  if (account) {
    const perAccount = readJson(join(lastSessionDir, `${account}.json`), null);
    if (perAccount) return perAccount;
    const global = readJson(lastSessionFile, null);
    return global?.account === account ? global : null;
  }
  return readJson(lastSessionFile, null);
}
function recordLastSession(account, event) {
  if (!account || !event?.transcript_path || !event?.session_id) return;
  const record = {
    account,
    session_id: event.session_id,
    transcript_path: event.transcript_path,
    cwd: event.cwd || process.cwd(),
    updated_at: Date.now(),
    pid: process.pid,
  };
  try {
    writeJsonAtomic(join(lastSessionDir, `${account}.json`), record);
    writeJsonAtomic(lastSessionFile, record);
  } catch { /* non-critical */ }
}
// Read only the tail of a transcript (they can be hundreds of MB) to see what
// the last user message was. Used to avoid appending the same auto-continue
// note on every failover.
function lastUserText(path) {
  let fd = null;
  try {
    const size = statSync(path).size;
    const bytes = Math.min(size, 512 * 1024);
    if (!bytes) return '';
    const buf = Buffer.alloc(bytes);
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, bytes, size - bytes);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== 'user') continue;
      const content = entry.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '';
      return String(text).trim();
    }
  } catch { /* fall through */ }
  finally { if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } } }
  return '';
}

// ---------------------------------------------------------------- tmux panes

function execSafe(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch { return null; }
}
function tmuxBin() {
  if (process.env.CLAUDE_ROSTER_TMUX_BIN) return process.env.CLAUDE_ROSTER_TMUX_BIN;
  const local = join(homedir(), 'bin', 'tmux');
  return existsSync(local) ? local : 'tmux';
}
let tmuxSocketArgs = null;
function tmuxArgs() {
  if (tmuxSocketArgs) return tmuxSocketArgs;
  const candidates = [];
  if (process.env.CLAUDE_ROSTER_TMUX_SOCKET) candidates.push(['-L', process.env.CLAUDE_ROSTER_TMUX_SOCKET]);
  candidates.push([]);
  candidates.push(['-L', 'main']);
  candidates.push(['-L', 'default']);
  for (const args of candidates) {
    const probe = execSafe(tmuxBin(), [...args, 'list-panes', '-a', '-F', '#{pane_id}']);
    if (probe !== null) { tmuxSocketArgs = args; return args; }
  }
  tmuxSocketArgs = [];
  return [];
}
function processTable() {
  const out = execSafe('ps', ['-axo', 'pid=,ppid=,command=']);
  if (!out) return new Map();
  const table = new Map();
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    table.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] });
  }
  return table;
}
function descendants(table, rootPid) {
  const result = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    for (const [childPid, info] of table) {
      if (info.ppid === pid) { result.push(childPid); stack.push(childPid); }
    }
  }
  return result;
}
function isClaudeCommand(command) {
  if (!command) return false;
  if (command.includes('claude-roster') || command.includes('claude-official.sh')) return false;
  if (command.includes('bg-pty-host') || command.includes('--bg-spare') || command.includes('daemon run')) return false;
  if (command.includes('--session-id')) return false;
  return /(^|\/)(claude|claude\.exe)(\s|$)/.test(command);
}
function claudeConfigDir(pid) {
  try {
    if (process.platform === 'darwin') {
      const out = execSafe('ps', ['eww', '-p', String(pid)]) || '';
      const match = out.match(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/);
      return match ? match[1] : null;
    }
    const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
    const entry = env.split('\0').find(item => item.startsWith('CLAUDE_CONFIG_DIR='));
    return entry ? entry.slice('CLAUDE_CONFIG_DIR='.length) : null;
  } catch { return null; }
}
function configLabel(configDir) {
  if (!configDir) return 'unknown';
  if (configDir === join(homedir(), '.claude-official')) return 'official';
  if (configDir === join(homedir(), '.claude')) return 'default';
  const accountsRoot = join(root, 'accounts') + '/';
  if (configDir.startsWith(accountsRoot)) return accountAlias(configDir.slice(accountsRoot.length).split('/')[0]);
  return basename(configDir);
}
function sessionsFor(configDir, cwd, limit = 3) {
  const dir = join(configDir, 'projects', projectHash(cwd));
  if (!existsSync(dir)) return [];
  const sessions = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    const path = join(dir, file);
    let st;
    try { st = statSync(path); } catch { continue; }
    sessions.push({
      session_id: basename(file, '.jsonl'),
      path,
      mtime: st.mtimeMs,
      size: st.size,
      summary: firstUserText(path),
      last: lastAssistantText(path),
    });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions.slice(0, limit);
}
function listTmuxPanes() {
  const out = execSafe(tmuxBin(), [...tmuxArgs(), 'list-panes', '-a', '-F',
    '#{session_name}:#{window_index}.#{pane_index}:::#{pane_pid}:::#{pane_current_command}:::#{pane_current_path}:::#{pane_title}']);
  if (!out) return null;
  const table = processTable();
  const panes = [];
  for (const line of out.split('\n')) {
    const parts = line.split(':::');
    if (parts.length < 4) continue;
    const [pane, panePidRaw, currentCommand, cwd, title] = parts;
    const panePid = Number(panePidRaw);
    const pids = [panePid, ...descendants(table, panePid)];
    const claudePids = pids.filter(pid => isClaudeCommand(table.get(pid)?.command));
    const captured = claudePids.length
      ? (execSafe(tmuxBin(), [...tmuxArgs(), 'capture-pane', '-p', '-t', pane, '-S', '-80']) || '').replace(/\s+/g, ' ')
      : '';
    panes.push({ pane, panePid, currentCommand, cwd, title: title || '', claudePids, captured });
  }
  return panes;
}

// ---------------------------------------------------------------- accounts / hooks

function readAuthStatus(name) {
  return new Promise(resolve => {
    let output = '';
    const child = spawnAccount(name, ['auth', 'status', '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { CC_OFFICIAL_SAFE: '1', CLAUDE_ROSTER_EVENT_DIR: '' },
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 40000);
    child.stdout.on('data', data => { if (output.length < 65536) output += data; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('exit', () => {
      clearTimeout(timer);
      // `auth status --json` exits 1 when logged out but still prints JSON.
      try { resolve(JSON.parse(output)); } catch { resolve(null); }
    });
  });
}
async function inspectAccount(name) {
  const status = await readAuthStatus(name);
  if (status) await rememberAccount(name, status);
  return status;
}
function isPaidAccount(status) {
  const plans = [status?.planTier, status?.subscriptionType].filter(Boolean).map(value => String(value).toLowerCase());
  // Accept Pro / Max / Ultra and their 5x/20x variants (e.g. max_5x, ultra20x).
  const paid = plan => /(^|[_-])(pro|max|ultra)($|[_-]|\d)/.test(plan);
  return status?.loggedIn === true && status?.authMethod === 'claude.ai' &&
    plans.length > 0 && plans.every(paid);
}

const sessionCommands = {
  'roster.md': 'claude-roster in-session commands',
  'roster-status.md': 'Show claude-roster account status and quota',
  'roster-limits.md': 'Show the claude-roster quota table',
  'roster-usage.md': 'Refresh stale usage and show claude-roster status',
  'roster-dashboard.md': 'Show the claude-roster quota dashboard once',
  'roster-stats.md': 'Show claude-roster token telemetry',
  'roster-doctor.md': 'Run the claude-roster health check',
  'roster-fix.md': 'Repair claude-roster hooks, statusline, and trust',
  'roster-accounts.md': 'List claude-roster accounts',
  'roster-login.md': 'Print the official login command for an account',
  'roster-switch.md': 'Print the exact command to continue this session on another account',
};

function writeSessionCommands(dir) {
  ensureDir(dir);
  // Migrate command files we installed under old names; leave user files alone.
  for (const file of readdirSync(dir)) {
    if (!/^(pool(\.md|-.+\.md)|(roster-(list|add|use)|claude-roster)\.md)$/.test(file)) continue;
    try {
      const text = readFileSync(join(dir, file), 'utf8');
      if (text.includes('[[claude-roster]]') || text.includes('[[claude-roster]]')) {
        rmSync(join(dir, file), { force: true });
      }
    } catch { /* non-critical */ }
  }
  for (const [file, description] of Object.entries(sessionCommands)) {
    const text = `---\ndescription: ${description}\ndisable-model-invocation: true\n---\n\n[[claude-roster]]\n`;
    writePrivate(join(dir, file), text);
  }
}

function installSessionCommands(name) {
  writeSessionCommands(join(profile(name), 'commands'));
}

function isSessionHookSpec(h) {
  const args = Array.isArray(h?.args) ? h.args : [];
  if (args.includes('__session-hook')) return true;
  return /[\\/]claude-(pool|roster)-session\.mjs$/.test(hookScript(h) || '');
}

function installSessionHook(dir) {
  ensureDir(dir);
  const rt = runtimePaths();
  const file = join(dir, 'settings.json');
  const data = readJson(file, {}) || {};
  data.hooks ??= {};
  data.hooks.UserPromptSubmit ??= [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 60)],
  });
  writePrivate(file, JSON.stringify(data, null, 2) + '\n');
  writeSessionCommands(join(dir, 'commands'));
}

function installHook(name) {
  const dir = profile(name);
  ensureDir(dir);
  const file = join(dir, 'settings.json');
  let data = {};
  if (existsSync(file)) {
    try { data = JSON.parse(readFileSync(file, 'utf8')); }
    catch { fail(t(`Cannot parse ${file}; fix its JSON first`, `无法解析 ${file}，请先修复 JSON`)); }
  }
  data.hooks ??= {};
  const rt = runtimePaths();
  const hookCommand = [scriptCommand(rt.hook, [], 10)];
  const isRosterHook = h => {
    const script = hookScript(h);
    return script === rt.hook || script === hook;
  };
  const hasHook = (event) => data.hooks[event]?.some(rule => rule.hooks?.some(isRosterHook));

  // Remove the old bash hook so the same event is not written twice.
  for (const event of ['StopFailure', 'Stop', 'SessionStart', 'Notification']) {
    if (!Array.isArray(data.hooks[event])) continue;
    data.hooks[event] = data.hooks[event].filter(rule =>
      !rule.hooks?.some(h => legacyHooks.has(hookScript(h)) || legacyHooks.has(h.command)));
  }

  data.hooks.StopFailure ??= [];
  const stopFailureMatcher = 'rate_limit|billing_error|authentication_failed|oauth_org_not_allowed|account_on_hold|cloud_credential_error';
  for (const rule of data.hooks.StopFailure) {
    if (rule.hooks?.some(isRosterHook)) {
      rule.matcher = stopFailureMatcher;
    }
  }
  if (!hasHook('StopFailure')) {
    data.hooks.StopFailure.push({ matcher: stopFailureMatcher, hooks: hookCommand });
  }
  data.hooks.Stop ??= [];
  if (!hasHook('Stop')) data.hooks.Stop.push({ hooks: hookCommand });
  data.hooks.SessionStart ??= [];
  if (!hasHook('SessionStart')) data.hooks.SessionStart.push({ hooks: hookCommand });
  data.hooks.Notification ??= [];
  if (!hasHook('Notification')) data.hooks.Notification.push({ matcher: 'rate_limit', hooks: hookCommand });

  // In-session /roster commands: the main entry's hidden mode blocks the
  // prompt and answers locally. One file, no extra session binary to ship.
  data.hooks.UserPromptSubmit ??= [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 60)],
  });

  const quote = value => `"${String(value).replace(/"/g, '\\"')}"`;
  const desiredStatusLine = isWin
    ? `${quote(process.execPath)} ${quote(rt.statusline)}`
    : quote(rt.statusline);
  if (data.statusLine && data.statusLine.command && data.statusLine.command !== desiredStatusLine) {
    data._claudePool = { ...(data._claudePool || {}), previousStatusLine: data.statusLine };
  }
  data.statusLine = { type: 'command', command: desiredStatusLine, refreshInterval: 5 };
  writePrivate(file, JSON.stringify(data, null, 2) + '\n');
  installSessionCommands(name);
}

function removeSessionHook(dir) {
  const file = join(dir, 'settings.json');
  const data = readJson(file, null);
  if (data?.hooks?.UserPromptSubmit) {
    data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
      !rule.hooks?.some(isSessionHookSpec));
    if (!data.hooks.UserPromptSubmit.length) delete data.hooks.UserPromptSubmit;
    if (!Object.keys(data.hooks).length) delete data.hooks;
    writePrivate(file, JSON.stringify(data, null, 2) + '\n');
  }
  const commandsDir = join(dir, 'commands');
  if (existsSync(commandsDir)) {
    for (const file of readdirSync(commandsDir)) {
      if (!/^(?:claude-)?roster(\.md|-.+\.md)$/.test(file)) continue;
      const path = join(commandsDir, file);
      try {
        if (readFileSync(path, 'utf8').includes('[[claude-roster]]') ||
            readFileSync(path, 'utf8').includes('[[claude-roster]]')) {
          rmSync(path, { force: true });
        }
      } catch { /* non-critical */ }
    }
  }
}

function hookStatus(name) {
  const file = join(profile(name), 'settings.json');
  const data = readJson(file, null);
  if (!data) return { ok: false, missing: ['settings.json'] };
  const rt = runtimePaths();
  const isRosterHook = h => {
    const script = hookScript(h);
    return script === rt.hook || script === hook;
  };
  const events = ['StopFailure', 'Stop', 'SessionStart', 'Notification'];
  const missing = events.filter(event =>
    !data.hooks?.[event]?.some(rule => rule.hooks?.some(isRosterHook)));
  const statuslineOk = String(data.statusLine?.command || '').includes(basename(rt.statusline));
  if (!statuslineOk) missing.push('statusLine');
  const sessionOk = data.hooks?.UserPromptSubmit?.some(rule =>
    rule.hooks?.some(isSessionHookSpec));
  if (!sessionOk) missing.push('UserPromptSubmit');
  return { ok: missing.length === 0, missing };
}

// Copy onboarding / project trust / bypass acceptance from accounts that have
// already gone through the prompts, so an account switch does not stall on
// "trust this folder" or the bypass warning. Never copies auth fields.
function prepareAccount(name, cwd, sourceName, allNames, forceCwdTrust = false) {
  try {
    const targetConfigPath = join(profile(name), '.claude.json');
    const targetSettingsPath = join(profile(name), 'settings.json');
    const target = readJson(targetConfigPath, {}) || {};
    const sources = [];
    const addSource = dir => { if (dir && !sources.includes(dir)) sources.push(dir); };
    if (sourceName && sourceName !== name) addSource(profile(sourceName));
    for (const other of allNames || []) if (other !== name) addSource(profile(other));
    addSource(join(homedir(), '.claude'));
    // Pre-pool official sessions keep their trust history here.
    addSource(join(homedir(), '.claude-official'));

    const onboardingKeys = [
      'hasCompletedOnboarding', 'lastOnboardingVersion', 'ccOnboardingFlags',
      'hasSeenTasksHint', 'lastReleaseNotesSeen', 'lastClawdEntranceVersion', 'hasOpenedAgentsView',
    ];
    const trustedPaths = new Set();
    if (forceCwdTrust && cwd) trustedPaths.add(cwd);
    let theme = null;
    let skipDangerous = false;

    for (const dir of sources) {
      const config = readJson(join(dir, '.claude.json'), null);
      if (config) {
        for (const key of onboardingKeys) {
          if (target[key] === undefined && config[key] !== undefined) target[key] = config[key];
        }
        if (config.hasCompletedOnboarding === true) target.hasCompletedOnboarding = true;
        if (config.lastOnboardingVersion !== undefined) target.lastOnboardingVersion = config.lastOnboardingVersion;
        // Trust is per absolute cwd. Carry every already-trusted project from
        // any account/default config, not just the current directory, so a
        // resumed session in another project does not stop on the trust prompt.
        for (const [projectPath, entry] of Object.entries(config.projects || {})) {
          if (entry?.hasTrustDialogAccepted === true) trustedPaths.add(projectPath);
        }
      }
      const settings = readJson(join(dir, 'settings.json'), null);
      if (settings) {
        if (!theme && settings.theme) theme = settings.theme;
        if (settings.skipDangerousModePermissionPrompt === true) skipDangerous = true;
      }
    }

    target.projects ??= {};
    for (const projectPath of trustedPaths) {
      target.projects[projectPath] = { ...(target.projects[projectPath] || {}), hasTrustDialogAccepted: true };
    }
    writePrivate(targetConfigPath, JSON.stringify(target, null, 2) + '\n');

    const targetSettings = readJson(targetSettingsPath, {}) || {};
    let changed = false;
    if (targetSettings.theme === undefined && theme) { targetSettings.theme = theme; changed = true; }
    if (skipDangerous && targetSettings.skipDangerousModePermissionPrompt !== true) {
      targetSettings.skipDangerousModePermissionPrompt = true;
      changed = true;
    }
    if (changed) writePrivate(targetSettingsPath, JSON.stringify(targetSettings, null, 2) + '\n');
  } catch { /* onboarding prep must never block a switch */ }
}

function wrapperProxy() {
  if (!hasWrapper) return null;
  try {
    const text = readFileSync(wrapper, 'utf8');
    const match = text.match(/PROXY="?\$\{CC_OFFICIAL_PROXY:-([^}"]+)\}"/) ||
                  text.match(/PROXY="(http[^"\s]+)"/) ||
                  text.match(/PROXY=(http\S+)/);
    return match ? match[1] : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- commands

if (cmd === '__session-hook') {
  runSessionHook();
} else if (cmd === 'session') {
  const action = (process.argv[3] || 'help').toLowerCase();
  const configFlag = process.argv.indexOf('--config');
  const dir = resolve(configFlag !== -1 && process.argv[configFlag + 1]
    ? process.argv[configFlag + 1]
    : (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')));
  if (action === 'install') {
    installSessionHook(dir);
    console.log(t(`/roster commands installed in ${dir}`, `/roster 命令已安装到 ${dir}`));
    console.log(t('Restart any session that was already running to load them.', '已经开着的会话需要重启一次才会加载。'));
  } else if (action === 'remove') {
    removeSessionHook(dir);
    console.log(t(`/roster commands removed from ${dir}`, `已从 ${dir} 移除 /roster 命令`));
  } else {
    console.log(t(`Usage: ${prog} session install|remove [--config <claude config dir>]
  default target: $CLAUDE_CONFIG_DIR or ~/.claude

This makes /roster* available in any Claude Code session that uses that config,
not only in accounts launched by ${prog}.`, `用法：${prog} session install|remove [--config <Claude 配置目录>]
  默认目标：$CLAUDE_CONFIG_DIR 或 ~/.claude

安装后，使用该配置的任意 Claude Code 会话都能用 /roster*，
不再局限于 ${prog} 启动的账号会话。`));
  }
} else if (cmd === 'login') {
  const loginArgs = process.argv.slice(3);
  const openBrowser = loginArgs.includes('--browser');
  const requested = loginArgs.find(arg => !arg.startsWith('-'));
  // No name: add a new account. Its name is derived from the email prefix
  // after OAuth completes, so there is no separate slot-naming step.
  const existing = requested ? resolveAccount(requested, configuredAccounts()) : null;
  if (requested && !existing) {
    fail(t(`Unknown account: ${requested}. Run ${prog} login without a name to add one.`, `未知账号: ${requested}。运行 ${prog} login（不带名字）添加新账号。`));
  }
  ensureLauncher();
  const loginEnv = { CC_OFFICIAL_SAFE: '1' };
  if (!openBrowser) {
    try {
      const bin = noBrowserBinDir();
      loginEnv.PATH = `${bin}:${process.env.PATH || ''}`;
      loginEnv.BROWSER = join(bin, 'browser');
    } catch { /* fall back to the system browser */ }
  }
  // `claude auth login` must not go through a wrapper that forces a specific
  // browser/profile (for example the Tokyo Chrome wrapper); launch it directly
  // with the target config dir and the same proxy.
  const proxy = usageProxy();
  if (proxy) {
    Object.assign(loginEnv, {
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
      http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    });
  }
  const noProxy = [process.env.NO_PROXY || process.env.no_proxy || '', '127.0.0.1', 'localhost', '::1']
    .filter(Boolean).join(',');
  Object.assign(loginEnv, { NO_PROXY: noProxy, no_proxy: noProxy });
  const email = existing ? readAccountsInfo()[existing]?.email : '';
  const authArgs = ['auth', 'login', ...(email ? ['--email', email] : [])];
  const pendingName = existing || `.login-${process.pid}-${Date.now()}`;
  if (!existing) ensureDir(profile(pendingName));
  const fifo = process.env.CLAUDE_ROSTER_LOGIN_FIFO || '';
  let stdinFd = null;
  let stdio = 'inherit';
  if (fifo) {
    try {
      stdinFd = openSync(fifo, 'r+');
      stdio = [stdinFd, 'inherit', 'inherit'];
    } catch { stdinFd = null; }
  }
  const child = spawnAccount(pendingName, authArgs, {
    stdio,
    env: loginEnv,
    useWrapper: false,
  });
  if (stdinFd !== null) { try { closeSync(stdinFd); } catch { /* ignore */ } }
  child.on('exit', async (code, signal) => {
    if (code === 0 && existing) clearAuthError(existing);
    if (!existing) {
      if (code === 0) await finalizeNewAccount(pendingName);
      else rmSync(profile(pendingName), { recursive: true, force: true });
    }
    const stateFile = process.env.CLAUDE_ROSTER_LOGIN_STATE || '';
    if (stateFile) {
      try {
        const state = readJson(stateFile, null);
        if (state?.fifo === fifo) {
          rmSync(stateFile, { force: true });
          rmSync(fifo, { force: true });
        }
      } catch { /* ignore */ }
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
} else if (cmd === 'accounts' && (process.argv.slice(3).includes('--brief') || process.argv.slice(3).includes('--paths'))) {
  const info = readAccountsInfo();
  const showPaths = process.argv.slice(3).includes('--paths');
  const list = configuredAccounts();
  if (!list.length) {
    console.log(t(`No accounts yet. Run ${prog} login — the account is named after your email prefix.`, `还没有账号。运行 ${prog} login —— 账号会自动用邮箱前缀命名。`));
  }
  list.forEach((name, i) => {
    const meta = info[name] || {};
    const detail = meta.email
      ? `${meta.email}${meta.planLabel ? ` (${meta.planLabel})` : ''}`
      : t('not signed in', '未登录');
    console.log(`${i + 1}. ${name} — ${detail}${showPaths ? ` — ${profile(name)}` : ''}`);
  });
} else if (cmd === 'status') {
  ensureLauncher();
  const statusArgs = process.argv.slice(3);
  const brief = statusArgs.some(arg => arg === '--brief' || arg === '-b');
  const cached = statusArgs.includes('--cached');
  if (brief && cached) {
    const state = readState();
    const infoMap = readAccountsInfo();
    for (const name of accounts()) {
      const meta = infoMap[name] || {};
      const label = accountLabel(name, meta);
      if (!meta.email && !meta.prefix) { console.log(`${label} → ${paint('33', t('unverified (cached)', '无法核实（缓存）'))}`); continue; }
      if (meta.loggedIn === false) {
        const lastPlan = meta.planLabel ? t(` (last ${meta.planLabel})`, `（上次 ${meta.planLabel}）`) : '';
        console.log(`${label} → ${paint('31', t('not signed in', '未登录'))}${lastPlan}`);
        continue;
      }
      const { usage: usageData, stale, authError: authProblem } = statusUsage(name);
      const usage = usageDisplay(usageData) || paint('33', t('usage unknown', '用量未知'));
      const staleMark = stale ? paint('33', t(` [cache ${usageAge(usageData)}]`, ` [缓存 ${usageAge(usageData)}]`)) : '';
      const authMark = authProblem ? paint('31', t(' [re-login]', ' [需重新登录]')) : '';
      const cooldown = Number(state.accounts?.[name]?.cooldown_until || 0);
      const cooling = cooldown > Date.now() ? paint('31', t(` [cooldown until ${isoTime(cooldown)}]`, ` [冷却至 ${isoTime(cooldown)}]`)) : '';
      const leased = leaseAlive(state.accounts?.[name]?.lease) ? paint('32', t(' [in use]', ' [使用中]')) : '';
      console.log(`${label} (${meta.planLabel || t('Unknown', '未知')}) | ${usage}${staleMark}${authMark}${cooling}${leased}`);
    }
  } else if (brief) {
    const names = accounts();
    const state = readState();
    const results = await Promise.all(names.map(async name => ({ name, status: await inspectAccount(name) })));
    const infoMap = readAccountsInfo();
    for (const { name, status } of results) {
      const meta = infoMap[name] || {};
      const label = accountLabel(name, meta, status);
      if (!status) { console.log(`${label} → ${paint('33', t('unverified', '无法核实'))}`); continue; }
      if (status.loggedIn !== true) {
        const lastPlan = meta.planLabel ? t(` (last ${meta.planLabel})`, `（上次 ${meta.planLabel}）`) : '';
        console.log(`${label} → ${paint('31', t('not signed in', '未登录'))}${lastPlan}`);
        continue;
      }
      const plan = planLabel(status.planTier || status.subscriptionType);
      const suffix = isPaidAccount(status) ? '' : paint('33', t(' [not Pro/Max/Ultra]', ' [非 Pro/Max/Ultra]'));
      const { usage: usageData, stale, authError: authProblem } = statusUsage(name);
      const usage = usageDisplay(usageData) || paint('33', t('usage unknown', '用量未知'));
      const staleMark = stale ? paint('33', t(` [cache ${usageAge(usageData)}]`, ` [缓存 ${usageAge(usageData)}]`)) : '';
      const authMark = authProblem ? paint('31', t(' [re-login]', ' [需重新登录]')) : '';
      const cooldown = Number(state.accounts?.[name]?.cooldown_until || 0);
      const cooling = cooldown > Date.now() ? paint('31', t(` [cooldown until ${isoTime(cooldown)}]`, ` [冷却至 ${isoTime(cooldown)}]`)) : '';
      const leased = leaseAlive(state.accounts?.[name]?.lease) ? paint('32', t(' [in use]', ' [使用中]')) : '';
      console.log(`${label} (${plan})${suffix} | ${usage}${staleMark}${authMark}${cooling}${leased}`);
    }
  } else {
    for (const name of accounts()) {
      console.log(`\n[${name}]`);
      const child = spawnAccount(name, ['auth', 'status', '--text'], {
        stdio: 'inherit',
        env: { CC_OFFICIAL_SAFE: '1' },
      });
      await new Promise(resolve => child.on('exit', resolve));
    }
  }
} else if (cmd === 'limits' || cmd === 'accounts') {
  ensureLauncher();
  const names = cmd === 'accounts' ? configuredAccounts() : accounts();
  if (!names.length) {
    console.log(t(`No accounts yet. Run ${prog} login — the account is named after your email prefix.`, `还没有账号。运行 ${prog} login —— 账号会自动用邮箱前缀命名。`));
  } else {
  const state = readState();
  const cached = process.argv.slice(3).includes('--cached');
  const results = cached
    ? names.map(name => ({ name, status: null }))
    : await Promise.all(names.map(async name => ({ name, status: await inspectAccount(name) })));
  const info = readAccountsInfo();
  const fmtUsage = value => (typeof value === 'number' && Number.isFinite(value))
    ? `${colorBar(value)} ${paint(usageColor(value), `${Math.round(value)}%`)}`
    : '—';
  const plainUsage = value => (typeof value === 'number' && Number.isFinite(value))
    ? `${usageBar(value)} ${Math.round(value)}%` : '—';
  const fmtReset = value => resetLabel(value) || '—';
  const pad = (text, plain, width) => text + ' '.repeat(Math.max(0, width - plain.length));
  console.log('#  account              plan        5h             reset    7d             reset    status');
  const staleRows = [];
  const authRows = [];
  results.forEach(({ name, status }, index) => {
    const meta = info[name] || {};
    const { usage: usageData, stale, authError: authProblem } = statusUsage(name);
    const usage = usageData || {};
    const plan = planLabel(meta.plan || status?.planTier || status?.subscriptionType) || '-';
    const baseLabel = String(meta.prefix || meta.email || name).slice(0, 20);
    const label = baseLabel + (authProblem ? '!' : stale ? '*' : '');
    if (stale) staleRows.push(`${baseLabel} ${usageAge(usage)}`);
    if (authProblem) authRows.push(baseLabel);
    const until = Number(state.accounts?.[name]?.cooldown_until || 0);
    const active = leaseAlive(state.accounts?.[name]?.lease);
    const statePlain = until > Date.now() ? `cooldown ${isoTime(until)}` : active ? 'active' : 'standby';
    const stateLabel = until > Date.now() ? paint('31', statePlain) : active ? paint('32', statePlain) : paint('90', statePlain);
    const reset5 = fmtReset(usage.five_hour_reset_at);
    const reset7 = fmtReset(usage.seven_day_reset_at);
    console.log(
      `${String(index + 1).padEnd(2)} ${label.padEnd(20)} ${String(plan).padEnd(10)} ` +
      `${pad(fmtUsage(usage.five_hour), plainUsage(usage.five_hour), 13)} ` +
      `${pad(paint('90', reset5), reset5, 8)} ` +
      `${pad(fmtUsage(usage.seven_day), plainUsage(usage.seven_day), 13)} ` +
      `${pad(paint('90', reset7), reset7, 8)} ${stateLabel}`
    );
  });
  if (staleRows.length) console.log(t(`\n* usage cache older than 24h: ${staleRows.join(', ')}`, `\n* 用量缓存超过 24 小时：${staleRows.join('，')}`));
  if (authRows.length) console.log(t(`\n! sign-in expired: ${authRows.join(', ')}; run claude-roster login <account>`, `\n! 登录已失效：${authRows.join('，')}；运行 claude-roster login <账号>`));
  const cooled = names.filter(name => Number(state.accounts?.[name]?.cooldown_until || 0) > Date.now()).length;
  if (cooled) console.log(t(`\n${cooled}/${names.length} accounts cooling down`, `\n${cooled}/${names.length} 个账号在冷却中`));
  }
} else if (cmd === 'dashboard') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const once = args.includes('--once') || json || !process.stdout.isTTY;
  const iFlag = args.indexOf('--interval');
  const seconds = Number(iFlag !== -1 ? args[iFlag + 1] : process.env.CLAUDE_ROSTER_DASH_INTERVAL || 5);
  const interval = Math.max(1, Number.isFinite(seconds) ? seconds : 5) * 1000;
  const names = accounts();
  const info = readAccountsInfo();
  const strategy = process.env.CLAUDE_ROSTER_STRATEGY || 'best';
  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 90);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || 90);

  const snapshot = () => {
    const state = readState();
    return names.map(name => {
      const meta = info[name] || {};
      const { usage: usageData, stale, authError: authProblem } = statusUsage(name);
      const usage = usageData || {};
      const until = Number(state.accounts?.[name]?.cooldown_until || 0);
      const active = leaseAlive(state.accounts?.[name]?.lease);
      return {
        name,
        who: meta.prefix || meta.email || name,
        plan: meta.plan ? planLabel(meta.plan) : (meta.planLabel || '?'),
        usage,
        stale,
        auth_error: authProblem?.error || null,
        status: until > Date.now() ? 'cooldown' : active ? 'active' : 'standby',
        cooldown_until: until > Date.now() ? until : null,
        active,
      };
    });
  };

  const cell = (usage, key, resetKey) => {
    const pct = usage[key];
    if (typeof pct !== 'number') return '—'.padEnd(22);
    const reset = resetLabel(usage[resetKey]);
    const plain = `${usageBar(pct)} ${String(Math.round(pct)).padStart(3)}%${reset ? ` ↻${reset}` : ''}`;
    const colored = `${colorBar(pct)} ${paint(usageColor(pct), `${String(Math.round(pct)).padStart(3)}%`)}${reset ? ` ${paint('90', `↻${reset}`)}` : ''}`;
    return colored + ' '.repeat(Math.max(0, 22 - plain.length));
  };

  const render = () => {
    const rows = snapshot();
    if (json) {
      console.log(JSON.stringify({ strategy, threshold5, threshold7, accounts: rows }, null, 2));
      return;
    }
    const lines = [];
    const stamp = new Date().toLocaleTimeString('en-GB', { hour12: false });
    lines.push(`claude-roster dashboard   ${stamp}   strategy=${strategy}   switch=${threshold5}/${threshold7}`);
    lines.push('#  account               plan        5h                    7d                    status');
    rows.forEach((row, index) => {
      const five = cell(row.usage, 'five_hour', 'five_hour_reset_at');
      const week = cell(row.usage, 'seven_day', 'seven_day_reset_at');
      let status = row.status === 'active' ? paint('32', 'active') : row.status === 'standby' ? paint('90', 'standby') : paint('31', row.status);
      if (row.cooldown_until) status = paint('31', `cool ↻${resetLabel(Math.floor(row.cooldown_until / 1000))}`);
      if (row.stale) status += paint('33', ' *');
      if (row.auth_error) status += paint('31', ' login');
      if (usageLimited(row.usage, threshold5, threshold7)) status += paint('1;31', ' !');
      lines.push(
        `${String(index + 1).padEnd(2)} ${String(row.who).slice(0, 20).padEnd(21)} ` +
        `${String(row.plan).slice(0, 10).padEnd(11)} ${five} ${week} ${status}`
      );
    });
    const cooled = rows.filter(row => row.cooldown_until).length;
    lines.push('');
    if (rows.some(row => row.stale)) {
      lines.push(t('* usage cache older than 24h', '* 用量缓存超过 24 小时'));
    }
    if (rows.some(row => row.auth_error)) {
      lines.push(t('login = sign-in expired; run claude-roster login <account>', 'login = 登录已失效；运行 claude-roster login <账号>'));
    }
    lines.push(t(
      `${rows.length} accounts · ${cooled} cooling · usage from local cache · ${once ? 'one-shot' : `refresh every ${interval / 1000}s · Ctrl-C to quit`}`,
      `${rows.length} 个账号 · ${cooled} 个冷却 · 数据来自本地缓存 · ${once ? '一次性输出' : `每 ${interval / 1000}s 刷新 · Ctrl-C 退出`}`
    ));
    const prefix = once ? '' : '\x1b[H\x1b[2J';
    process.stdout.write(`${prefix}${lines.join('\n')}\n`);
  };

  if (json || once) {
    render();
  } else {
    process.stdout.write('\x1b[?25l');
    const stop = () => { process.stdout.write('\x1b[?25h\n'); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    render();
    setInterval(render, interval);
  }
} else if (cmd === 'usage') {
  const args = process.argv.slice(3);
  const quiet = args.includes('--quiet') || args.includes('-q');
  const json = args.includes('--json');
  const inUse = args.includes('--in-use');
  const printAccounts = args.includes('--print-accounts');
  const maxAgeFlag = args.indexOf('--max-age');
  const maxAgeMs = maxAgeFlag !== -1 && Number(args[maxAgeFlag + 1]) > 0
    ? Number(args[maxAgeFlag + 1]) * 1000
    : 0;
  const accountFlag = args.indexOf('--account');
  const requested = accountFlag !== -1 ? args[accountFlag + 1] : null;
  let allNames = accounts();
  if (requested) {
    const resolved = resolveAccount(requested, allNames);
    if (!resolved) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
    allNames = [resolved];
  }
  const state = inUse ? readState() : null;
  const currentName = process.env.CLAUDE_ROSTER_ACCOUNT_NAME ||
    (/[\\/]accounts[\\/]([^\\/]+)$/.exec(process.env.CLAUDE_CONFIG_DIR || '')?.[1] || '');
  const names = inUse
    ? allNames.filter(name => leaseAlive(state.accounts?.[name]?.lease) || name === currentName)
    : allNames;
  const results = [];
  for (const name of names) {
    results.push({ name, ok: await refreshUsage(name, maxAgeMs), usage: readUsage(name) });
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  if (printAccounts) {
    for (const item of results) console.log(item.name);
  } else if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (!quiet) {
    for (const item of results) {
      console.log(`${item.name} → ${usageDisplay(item.usage) || (item.ok ? t('no usage', '无用量') : t('refresh failed', '刷新失败'))}`);
    }
  }
  process.exitCode = results.some(item => !item.ok && !item.usage) ? 1 : 0;
} else if (cmd === 'stats') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const quiet = args.includes('--quiet');
  const daysFlag = args.indexOf('--days');
  const days = Math.max(1, Math.min(365, Number(daysFlag !== -1 ? args[daysFlag + 1] : 7) || 7));
  const accountFlag = args.indexOf('--account');
  const onlyRequested = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const all = accounts();
  const only = onlyRequested && !['official', 'default'].includes(onlyRequested)
    ? resolveAccount(onlyRequested, all)
    : onlyRequested;
  if (onlyRequested && !only) fail(t(`Unknown account or config scope: ${onlyRequested}`, `未知账号或配置目录: ${onlyRequested}`));
  const cutoff = Date.now() - days * 86400 * 1000;
  const humanTokens = value => {
    const n = Number(value) || 0;
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(n);
  };
  const scopes = [];
  const addScope = (name, dir, label = name) => { if (dir && !scopes.some(scope => scope.dir === dir)) scopes.push({ name, label, dir }); };
  for (const name of all) addScope(name, profile(name), accountAlias(name));
  addScope('official', join(homedir(), '.claude-official'));
  addScope('default', join(homedir(), '.claude'));
  const chosen = only ? scopes.filter(scope => scope.name === only) : scopes;
  if (only && !chosen.length) fail(t(`Unknown account or config scope: ${onlyRequested}`, `未知账号或配置目录: ${onlyRequested}`));

  // Adopted sessions exist in both the pool account and the pre-pool official
  // config. Deduplicate by session filename, keeping the newest copy.
  const unique = new Map();
  for (const scope of chosen) {
    for (const file of listJsonlFiles(join(scope.dir, 'projects'), cutoff)) {
      const key = basename(file.path);
      const previous = unique.get(key);
      if (!previous || file.mtime > previous.mtime) unique.set(key, { ...file, scope: scope.name });
    }
  }
  const byScope = new Map();
  for (const file of unique.values()) {
    if (!byScope.has(file.scope)) byScope.set(file.scope, []);
    byScope.get(file.scope).push(file);
  }

  const rows = [];
  for (const scope of chosen) {
    const files = byScope.get(scope.name) || [];
    if (!files.length && !all.includes(scope.name)) continue;
    if (!quiet && process.stderr.isTTY) note(t(`Counting ${scope.label}…`, `统计 ${scope.label}…`));
    const totals = { files: files.length, messages: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
    const models = new Map();
    for (const file of files) {
      await new Promise(resolve => {
        const input = createReadStream(file.path, { encoding: 'utf8' });
        const rl = createReadline({ input, crlfDelay: Infinity });
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        rl.on('line', line => {
          if (!line.includes('"usage"')) return;
          let entry;
          try { entry = JSON.parse(line); } catch { return; }
          const usage = entry?.message?.usage || entry?.usage;
          if (!usage) return;
          const model = entry?.message?.model || entry?.model || 'unknown';
          const current = models.get(model) || { messages: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
          const add = (totalKey, usageKey) => {
            const value = Number(usage[usageKey]);
            if (!Number.isFinite(value)) return;
            totals[totalKey] += value;
            current[totalKey] += value;
          };
          add('input', 'input_tokens');
          add('output', 'output_tokens');
          add('cache_read', 'cache_read_input_tokens');
          add('cache_write', 'cache_creation_input_tokens');
          totals.messages++;
          current.messages++;
          models.set(model, current);
        });
        rl.on('close', finish);
        rl.on('error', finish);
        input.on('error', finish);
      });
    }
    rows.push({ name: scope.name, label: scope.label, ...totals, models: Object.fromEntries(models) });
  }
  if (json) {
    console.log(JSON.stringify({ days, cutoff, accounts: rows }, null, 2));
  } else {
    console.log(t(`Token usage for the last ${days} days (by config scope, cache included)\n`, `最近 ${days} 天 token 用量（按配置目录，含缓存 token）\n`));
    const scopeWidth = Math.max(9, ...rows.map(row => String(row.label || row.name).length));
    console.log(`${'scope'.padEnd(scopeWidth)} files  msgs     input     output    cache rd   cache wr   total`);
    for (const row of rows) {
      const total = row.input + row.output + row.cache_read + row.cache_write;
      const label = String(row.label || row.name).slice(0, scopeWidth);
      console.log(
        `${label.padEnd(scopeWidth)} ${String(row.files).padStart(5)} ${String(row.messages).padStart(6)} ` +
        `${humanTokens(row.input).padStart(9)} ${humanTokens(row.output).padStart(9)} ` +
        `${humanTokens(row.cache_read).padStart(9)} ${humanTokens(row.cache_write).padStart(9)} ` +
        `${humanTokens(total).padStart(9)}`
      );
    }
    const total = rows.reduce((sum, row) => sum + row.input + row.output + row.cache_read + row.cache_write, 0);
    console.log(t(`\nTotal ${humanTokens(total)} tokens · counts assistant messages with a usage block`, `\n合计 ${humanTokens(total)} tokens · 只统计带 usage 的 assistant 消息`));
  }
} else if (cmd === 'sessions') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const all = args.includes('--all');
  const cwdFlag = args.indexOf('--cwd');
  const cwd = cwdFlag !== -1 && args[cwdFlag + 1] ? resolve(args[cwdFlag + 1]) : process.cwd();
  let limit = all ? 0 : 10;
  const nFlag = args.indexOf('-n');
  if (nFlag !== -1 && Number(args[nFlag + 1]) > 0) limit = Number(args[nFlag + 1]);
  const result = listSessions(cwd, limit);
  if (json) {
    console.log(JSON.stringify({ cwd, hash: result.hash, total: result.total, sessions: result.sessions }, null, 2));
  } else {
    console.log(t(`Project: ${cwd}`, `项目: ${cwd}`));
    console.log(t(`Directory: projects/${result.hash} (${result.total} sessions${limit && result.total > limit ? `, showing latest ${limit}` : ''})\n`, `目录: projects/${result.hash}（共 ${result.total} 个会话${limit && result.total > limit ? `，显示最近 ${limit} 个` : ''}）\n`));
    if (!result.sessions.length) {
      console.log(t('No sessions found.', '没有找到会话。'));
    }
    for (const s of result.sessions) {
      console.log(`${isoTime(s.mtime)}  ${String(s.accountLabel || s.account).padEnd(16)}  ${s.session_id}  ${humanSize(s.size)}`);
      console.log(`  ${s.summary || t('(no summary)', '(无摘要)')}`);
      console.log(`  ${s.path}\n`);
    }
  }
} else if (cmd === 'panes') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const all = args.includes('--all');
  const panes = listTmuxPanes();
  if (panes === null) fail(t('tmux is not running (or this user cannot reach the tmux server)', 'tmux 没有运行（或当前用户连不上 tmux server）'));
  const result = [];
  for (const pane of panes) {
    const rows = [];
    for (const pid of pane.claudePids) {
      const configDir = claudeConfigDir(pid) || join(homedir(), '.claude-official');
      rows.push({
        pid,
        config: configLabel(configDir),
        configDir,
        sessions: sessionsFor(configDir, pane.cwd, 3),
      });
    }
    if (rows.length || all) result.push({ ...pane, rows });
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (!result.length) console.log(t('No tmux pane is running Claude.', '没有找到正在运行 Claude 的 tmux pane。'));
    for (const pane of result) {
      console.log(`tmux ${pane.pane}  title ${pane.title || '-'}  cwd ${pane.cwd}`);
      if (!pane.rows.length) { console.log(t('  (no claude process)\n', '  (没有 claude 进程)\n')); continue; }
      for (const row of pane.rows) {
        console.log(`  pid ${row.pid}  config ${row.config} (${row.configDir})`);
        if (!row.sessions.length) { console.log(t('  No session files for this project\n', '  没有找到该项目的会话文件\n')); continue; }
        row.sessions.forEach((s, i) => {
          const visible = [String(s.last || '').replace(/\s+/g, ' ').slice(-40),
                           String(s.last || '').replace(/\s+/g, ' ').slice(0, 40)]
            .filter(text => text.length >= 8)
            .some(text => pane.captured.includes(text));
          console.log(`  ${i + 1}. ${isoTime(s.mtime)}  ${humanSize(s.size)}  ${s.session_id}${visible ? t('  ← visible on screen', '  ← 当前屏幕可见') : ''}`);
          console.log(`     first: ${s.summary || t('(no summary)', '(无摘要)')}`);
          console.log(`     last:  ${s.last || t('(none)', '(无)')}`);
          console.log(`     ${s.path}`);
        });
        const newest = row.sessions[0];
        console.log(t('  Resume: /exit in this pane, then run:', '  接续: 在这个 pane 里 /exit，然后运行:'));
        console.log(`    ~/bin/claude-official.sh --resume ${newest.path}\n`);
      }
    }
  }
} else if (cmd === 'adopt') {
  const args = process.argv.slice(3);
  const accountFlag = args.indexOf('--account');
  let targetAccount = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const sourceArg = args.find((arg, i) => arg !== '--account' && (accountFlag === -1 || i !== accountFlag + 1));
  if (!sourceArg) fail(t(`Usage: ${prog} adopt <session-id|jsonl path> [--account <account>]`, `用法: ${prog} adopt <session-id|jsonl路径> [--account <账号>]`));
  let source;
  if (sourceArg.endsWith('.jsonl') && existsSync(sourceArg)) {
    source = resolve(sourceArg);
  } else {
    const matches = findSessionById(sourceArg);
    if (!matches.length) fail(t(`Session not found: ${sourceArg}`, `找不到会话: ${sourceArg}`));
    if (matches.length > 1) {
      fail(t(`Session ${sourceArg} exists in multiple accounts; pass an absolute path:\n${matches.map(m => `  ${m.path}`).join('\n')}`, `会话 ${sourceArg} 同时存在于多个账号，请传绝对路径:\n${matches.map(m => `  ${m.path}`).join('\n')}`));
    }
    source = matches[0].path;
  }
  const names = accounts();
  if (targetAccount) {
    const requested = targetAccount;
    targetAccount = resolveAccount(requested, names);
    if (!targetAccount) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  }
  targetAccount ||= names[0];
  const cwd = sessionCwd(source) || process.cwd();
  const targetDir = join(profile(targetAccount), 'projects', projectHash(cwd));
  ensureDir(targetDir);
  const target = join(targetDir, basename(source));
  if (existsSync(target)) fail(t(`Target already exists: ${target}`, `目标已存在: ${target}`));
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  const subagents = join(dirname(source), basename(source, '.jsonl'));
  if (existsSync(subagents)) cpSync(subagents, join(targetDir, basename(subagents)), { recursive: true });
  console.log(t(`Imported into ${accountAlias(targetAccount)}: ${target}`, `已导入到 ${accountAlias(targetAccount)}: ${target}`));
  console.log(t(`Resume: ${prog} --account ${accountAlias(targetAccount)} --resume ${basename(source, '.jsonl')}`, `恢复: ${prog} --account ${accountAlias(targetAccount)} --resume ${basename(source, '.jsonl')}`));
} else if (cmd === 'prepare') {
  const cwd = process.argv[3] ? resolve(process.argv[3]) : process.cwd();
  const names = accounts();
  for (const name of names) prepareAccount(name, cwd, null, names, true);
  console.log(t(`Prepared onboarding / trust / bypass for ${names.length} accounts in ${cwd}`, `已为 ${names.length} 个账号预置 ${cwd} 的 onboarding / trust / bypass 状态`));
} else if (cmd === 'doctor') {
  const args = process.argv.slice(3);
  const fix = args.includes('--fix');
  const names = configuredAccounts();
  const state = readState();
  const issues = [];
  console.log(`root:    ${root}`);
  console.log(`launcher: ${hasWrapper ? wrapper : `${claudeBin} (direct)`}`);
  if (!hasWrapper) {
    try { execFileSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 10000 }); }
    catch { issues.push(t(`Cannot find Claude Code: ${claudeBin}`, `找不到 Claude Code: ${claudeBin}`)); }
  }
  console.log(`accounts: ${names.length ? names.map(accountAlias).join(', ') : t('(none yet)', '(还没有账号)')}`);
  if (fix && names.length) {
    ensureDir(root);
    for (const name of names) installHook(name);
    for (const name of names) prepareAccount(name, process.cwd(), null, names, true);
    console.log(t('Auto-repair: hooks / statusline / trust / onboarding', '自动修复: hooks / statusline / trust / onboarding'));
  } else if (fix) {
    console.log(t(`Auto-repair skipped: no accounts yet; run ${prog} login`, `自动修复跳过: 还没有账号，先运行 ${prog} login`));
  }
  const proxy = process.env.CC_OFFICIAL_PROXY || wrapperProxy();
  if (proxy) {
    try {
      const code = curlExec(['-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_code}', '--proxy', proxy, 'https://api.anthropic.com/v1/models'], { encoding: 'utf8' }).trim();
      console.log(`proxy:    ${proxy} → api.anthropic.com ${code || 'no-code'}`);
      if (!['200', '401', '403'].includes(code)) issues.push(t(`Proxy ${proxy} cannot reach api.anthropic.com`, `代理 ${proxy} 到不了 api.anthropic.com`));
    } catch (error) {
      console.log(t(`proxy:    ${proxy} → check failed (${error.message})`, `proxy:    ${proxy} → 检查失败（${error.message}）`));
      issues.push(t(`Proxy ${proxy} check failed`, `代理 ${proxy} 检查失败`));
    }
  } else {
    console.log(hasWrapper
      ? t('proxy:    (not set; the wrapper configures it)', 'proxy:    (未配置，依赖 wrapper 内部设置)')
      : t('proxy:    (not set; use HTTPS_PROXY or CLAUDE_ROSTER_USAGE_PROXY)', 'proxy:    (未配置；可用 HTTPS_PROXY 或 CLAUDE_ROSTER_USAGE_PROXY)'));
  }
  for (const name of names) {
    const status = await inspectAccount(name);
    const hooks = hookStatus(name);
    const usage = usageDisplay(readUsage(name));
    const cooldown = Number(state.accounts?.[name]?.cooldown_until || 0);
    const parts = [];
    parts.push(status ? (status.loggedIn ? `${status.email || t('(no email)', '(无邮箱)')} (${planLabel(status.planTier || status.subscriptionType)})` : t('not signed in', '未登录')) : t('unverified', '无法核实'));
    parts.push(usage ? usage : t('no usage cache', '无用量缓存'));
    if (cooldown > Date.now()) parts.push(t(`cooldown until ${isoTime(cooldown)}`, `冷却至 ${isoTime(cooldown)}`));
    if (leaseAlive(state.accounts?.[name]?.lease)) parts.push(t('in use', '使用中'));
    console.log(`[${accountAlias(name)}] ${parts.join(' | ')}`);
    if (!hooks.ok) {
      console.log(t(`  hooks: missing ${hooks.missing.join(', ')} (run doctor --fix)`, `  hooks: 缺失 ${hooks.missing.join(', ')}（运行 doctor --fix 修复）`));
      issues.push(t(`${accountAlias(name)} hooks incomplete`, `${accountAlias(name)} hooks 不完整`));
    } else {
      console.log('  hooks: ok');
    }
    if (!status) issues.push(t(`${accountAlias(name)} unverified (proxy or login problem)`, `${accountAlias(name)} 无法核实（代理或登录问题）`));
    else if (!status.loggedIn) issues.push(t(`${accountAlias(name)} not signed in`, `${accountAlias(name)} 未登录`));
    else if (!isPaidAccount(status)) issues.push(t(`${name} is not Pro/Max/Ultra`, `${name} 不是 Pro/Max/Ultra`));
  }
  const last = readLastSession();
  if (last) console.log(`last:    ${accountAlias(last.account)} ${last.session_id} @ ${isoTime(last.updated_at)}`);
  else console.log(t('last:    (none)', 'last:    (无)'));
  if (issues.length) {
    console.log(t(`\nFound ${issues.length} issue(s):`, `\n发现 ${issues.length} 个问题:`));
    issues.forEach(issue => console.log(`  - ${issue}`));
    process.exitCode = 1;
  } else {
    console.log(t('\nAll checks passed.', '\n检查通过。'));
  }
} else if (cmd === 'log') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const nFlag = args.indexOf('-n');
  const count = nFlag !== -1 ? Number(args[nFlag + 1]) || 20 : 20;
  if (!existsSync(logFile)) { console.log(t('No log yet.', '还没有日志。')); }
  else {
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).slice(-count);
    if (json) { console.log(lines.join('\n')); }
    else {
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          const detail = Object.entries(e).filter(([k]) => !['ts', 'pid', 'event'].includes(k)).map(([k, v]) => `${k}=${v}`).join(' ');
          console.log(`${e.ts}  ${String(e.event || '-').padEnd(14)}  ${detail}`);
        } catch { console.log(line); }
      }
    }
  }
} else if (cmd === 'run') {
  const names = accounts();
  ensureLauncher();
  ensureDir(root);
  // Ranking uses the usage caches maintained by the 10-minute in-use refresher;
  // no bulk refresh here, so starting many sessions does not burst the API.
  const runDir = join(root, 'runtime', `${process.pid}-${Date.now()}`);
  ensureDir(runDir);
  const claudeArgs = [...forwardedArgs];

  let preferred = process.env.CLAUDE_ROSTER_ACCOUNT || null;
  const accountFlag = claudeArgs.indexOf('--account');
  if (accountFlag !== -1) {
    if (!claudeArgs[accountFlag + 1] || claudeArgs[accountFlag + 1].startsWith('-')) fail(t('--account needs an account name', '--account 需要一个账号名'));
    preferred = claudeArgs[accountFlag + 1];
    claudeArgs.splice(accountFlag, 2);
  }
  if (preferred) {
    const requested = preferred;
    preferred = resolveAccount(requested, names);
    if (!preferred) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  }

  const resumeLast = claudeArgs.includes('--resume-last');
  if (resumeLast) {
    claudeArgs.splice(claudeArgs.indexOf('--resume-last'), 1);
    let last = readLastSession(preferred || null);
    // The recorded transcript may not exist yet (Claude writes asynchronously)
    // or may have been cleaned up; fall back to the newest session for this cwd.
    if (!last || !last.transcript_path || !existsSync(last.transcript_path)) {
      const fallback = listSessions(process.cwd(), 20).sessions.find(s => !preferred || s.account === preferred);
      if (fallback) {
        last = {
          account: names.includes(fallback.account) ? fallback.account : null,
          session_id: fallback.session_id,
          transcript_path: fallback.path,
          cwd: process.cwd(),
          updated_at: fallback.mtime,
        };
      }
    }
    if (!last || !last.transcript_path || !existsSync(last.transcript_path)) {
      fail(preferred
        ? t(`Account ${preferred} has no resumable last-session; run normally once, or use ${prog} sessions --cwd ${process.cwd()}`, `账号 ${preferred} 没有可恢复的 last-session；先正常跑一次，或用 ${prog} sessions --cwd ${process.cwd()}`)
        : t(`No resumable last-session; run ${prog} normally once (or find a path with ${prog} sessions)`, `没有可恢复的 last-session；先用 ${prog} 正常跑一次（或 ${prog} sessions 找路径）`));
    }
    if (!preferred && last.account && names.includes(last.account)) preferred = last.account;
    if (!claudeArgs.some(arg => arg === '--resume' || arg === '-r')) {
      claudeArgs.unshift('--resume', last.transcript_path);
    }
    try {
      const record = { ...last, updated_at: Date.now(), pid: process.pid };
      if (last.account) writeJsonAtomic(join(lastSessionDir, `${last.account}.json`), record);
      writeJsonAtomic(lastSessionFile, record);
    } catch { /* non-critical */ }
    note(t(`Resuming last-session ${last.session_id || basename(last.transcript_path)} (account ${last.account || '-'})`, `恢复 last-session ${last.session_id || basename(last.transcript_path)}（账号 ${last.account || '-'}）`));
  }

  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 90);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || threshold5);
  const strategy = process.env.CLAUDE_ROSTER_STRATEGY || 'best';
  const cooldown = new Map();
  const initial = readState();
  for (const name of names) {
    const until = Number(initial.accounts?.[name]?.cooldown_until || 0);
    if (until > Date.now()) cooldown.set(name, until);
  }

  let resume = null;
  let resumeCompleted = false;
  let child = null;
  let currentName = null;
  let pending = null;
  let highUsage = null;
  let accountInvalid = false;
  let closing = false;
  let aborting = false;
  let usageTimer = null;
  let leaseTimer = null;
  const firstArgs = claudeArgs.filter((x, i) => !(i === 0 && x === '--'));

  const hudMode = (() => {
    const value = String(process.env.CLAUDE_ROSTER_HUD || 'card').toLowerCase();
    return ['off', 'line', 'card'].includes(value) ? value : 'card';
  })();
  function showHud(name, display, plan, usage, shared, previousName) {
    if (hudMode === 'off') return;
    const usageText = usage ? usageDisplay(usage) : t('usage unknown', '用量未知');
    const extras = [`switch ${threshold5}/${threshold7}`];
    if (shared) extras.push(t('shared', '共享'));
    if (resume) extras.push(t('resumed', '续会话'));
    const label = display || name;
    if (!process.stderr.isTTY) {
      note(t(`Using ${label}${plan}`, `使用 ${label}${plan}`));
      return;
    }
    const target = previousName ? `${previousName} → ${label}` : label;
    if (hudMode === 'line') {
      process.stderr.write(`${prog}: ${target}${plan} │ ${usageText} │ ${extras.join(' · ')}\n`);
      return;
    }
    const prefix = `${prog}: `;
    const pad = ' '.repeat(prefix.length);
    process.stderr.write(`${prefix}${target}${plan}\n`);
    process.stderr.write(`${pad}${usageText} │ ${extras.join(' · ')}\n`);
  }

  logEvent({ event: 'run_start', args: firstArgs.join(' '), strategy, threshold5, threshold7 });

  function drainEvents() {
    let files;
    try { files = readdirSync(runDir).filter(x => x.startsWith('event-')); } catch { return; }
    for (const file of files.sort((a, b) => Number(b === 'event-usage.json') - Number(a === 'event-usage.json'))) {
      const path = join(runDir, file);
      let event;
      try { event = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      rmSync(path, { force: true });

      // Events from a different account (for example a background fork that
      // inherited this supervisor's event dir) must not be attributed to the
      // account currently in use.
      const sourceAccount = event._claude_roster_account || (event.kind === 'usage' ? event.account : '');
      if (sourceAccount && currentName && sourceAccount !== currentName) continue;

      if (event.kind === 'usage') {
        if (currentName) {
          const usage = {
            five_hour: event.five_hour,
            seven_day: event.seven_day,
            five_hour_reset_at: event.five_hour_reset_at,
            seven_day_reset_at: event.seven_day_reset_at,
            updated_at: Date.now(),
          };
          try { writeJsonAtomic(usageFile(currentName), usage); } catch { /* cache only */ }
        }
        if ((Number(event.five_hour) >= threshold5) || (Number(event.seven_day) >= threshold7)) highUsage = event;
        continue;
      }

      if (['SessionStart', 'Stop', 'StopFailure', 'Notification'].includes(event.hook_event_name)) {
        recordLastSession(currentName, event);
      }

      const notificationText = `${event.notification_type || ''} ${event.title || ''} ${event.message || ''}`;
      const switchErrors = ['rate_limit', 'billing_error', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'cloud_credential_error'];
      if (event.hook_event_name === 'Notification' && !event.agent_id &&
          (event.notification_type === 'rate_limit' || /rate.?limit|usage.?limit|limit reached/i.test(notificationText))) {
        pending = { ...event, reason: '限额错误' };
      } else if (event.hook_event_name === 'StopFailure' && switchErrors.includes(event.error) && !event.agent_id) {
        pending = {
          ...event,
          reason: event.error === 'rate_limit' ? '限额错误' : '订阅或登录状态失效',
        };
      } else if (event.hook_event_name === 'Stop' && !event.agent_id && (highUsage || accountInvalid) &&
                 Array.isArray(event.background_tasks) && event.background_tasks.length === 0 &&
                 Array.isArray(event.session_crons) && event.session_crons.length === 0) {
        pending = {
          ...event,
          reason: accountInvalid ? '订阅已失效'
            : `用量接近上限 (5h ${highUsage?.five_hour ?? '-'}%, 7d ${highUsage?.seven_day ?? '-'}%)`,
          completed: true,
        };
      }

      if (pending && child && !closing) {
        closing = true;
        const failedChild = child;
        // Both events are emitted after the main turn has ended.
        setTimeout(() => { if (child === failedChild) failedChild.kill('SIGTERM'); }, 1500);
      }
    }
  }

  const watcher = setInterval(drainEvents, 250);
  const membershipWatcher = setInterval(async () => {
    if (!child || !currentName || closing || aborting) return;
    const status = await inspectAccount(currentName);
    if (status && !isPaidAccount(status)) accountInvalid = true;
  }, 30 * 60 * 1000);

  function stopLeaseTimer() { if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; } }
  function startLeaseTimer(name) {
    stopLeaseTimer();
    leaseTimer = setInterval(() => heartbeatLease(name), 30_000);
  }
  function finish(code) {
    clearInterval(watcher);
    clearInterval(membershipWatcher);
    if (usageTimer) clearInterval(usageTimer);
    stopLeaseTimer();
    releaseLeaseSync(currentName);
    try { rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }

  async function rankAccounts() {
    const state = readState();
    const checked = await Promise.all(names.map(async name => {
      const until = Math.max(cooldown.get(name) || 0, Number(state.accounts?.[name]?.cooldown_until || 0));
      if (until > Date.now()) return { name, skip: 'cooldown', until };
      const leased = leaseAlive(state.accounts?.[name]?.lease);
      const status = await inspectAccount(name);
      if (!status) return { name, skip: 'unknown', until: Date.now() + 30_000, leased };
      if (!isPaidAccount(status)) return { name, skip: 'not-paid', until: Date.now() + 30 * 60 * 1000, leased };
      const usage = readUsage(name);
      if (usageLimited(usage, threshold5, threshold7)) {
        const resets = [Number(usage?.five_hour_reset_at), Number(usage?.seven_day_reset_at)]
          .filter(value => Number.isFinite(value) && value * 1000 > Date.now());
        return {
          name, skip: 'limited', leased, usage,
          until: resets.length ? Math.max(...resets) * 1000 : Date.now() + 5 * 60 * 1000,
        };
      }
      return { name, status, usage, score: usageScore(usage), leased };
    }));

    // Pick by remaining quota. Sharing an account between sessions is allowed;
    // leases are informational only and never exclude an account.
    const available = checked.filter(item => !item.skip);
    available.sort((a, b) => {
      if (strategy === 'priority') return names.indexOf(a.name) - names.indexOf(b.name);
      if (strategy === 'weekly-first') {
        const ar = Number(a.usage?.seven_day_reset_at), br = Number(b.usage?.seven_day_reset_at);
        const av = Number.isFinite(ar) ? ar : Infinity;
        const bv = Number.isFinite(br) ? br : Infinity;
        if (av !== bv) return av - bv;
      }
      if (a.score === null && b.score === null) return names.indexOf(a.name) - names.indexOf(b.name);
      if (a.score === null) return 1;
      if (b.score === null) return -1;
      if (a.score !== b.score) return a.score - b.score;
      return names.indexOf(a.name) - names.indexOf(b.name);
    });

    const skipped = checked.filter(item => item.skip);
    if (skipped.some(item => item.skip === 'not-paid' || item.skip === 'unknown')) {
      logEvent({ event: 'accounts_skipped', skipped: skipped.map(item => `${item.name}:${item.skip}`).join(',') });
    }
    return { available, skipped };
  }

  async function start() {
    if (aborting) return;
    const { available, skipped } = await rankAccounts();
    if (aborting) return;
    if (!available.length) {
      const now = Date.now();
      const next = skipped.length
        ? Math.min(...skipped.map(item => Number(item.until) || now + 30_000))
        : now + 30_000;
      const delay = Math.max(1000, Math.min(next - now, 15 * 60 * 1000));
      note(t(`No usable account; re-checking in ${Math.ceil(delay / 1000)}s`, `暂无可用账号，后台等待 ${Math.ceil(delay / 1000)} 秒后自动复查`));
      setTimeout(start, delay);
      return;
    }
    const choice = (preferred && available.find(item => item.name === preferred)) || available[0];
    preferred = null;
    const previousName = currentName;
    const name = choice.name;
    currentName = name;
    installHook(name);
    prepareAccount(name, process.cwd(), previousName, names, hasWrapper);
    const resumeCwd = resume ? sessionCwd(resume) : null;
    if (resumeCwd && resumeCwd !== process.cwd()) prepareAccount(name, resumeCwd, previousName, names, true);
    const shared = !!choice.leased;
    await acquireLease(name);
    startLeaseTimer(name);
    if (shared) {
      logEvent({ event: 'pick_shared', account: name, strategy, usage: usageLabel(choice.usage) });
    }
    logEvent({ event: 'pick', account: name, strategy, usage: usageLabel(choice.usage), shared });

    // On failover, only the transcript path and the continuation note are kept.
    // Extra CLI flags are intentionally not replayed (they may contain values and
    // a positional prompt; session settings still come from the transcript).
    const autoContinue = process.env.CLAUDE_ROSTER_AUTO_CONTINUE !== '0';
    const lastUser = resume ? lastUserText(resume) : '';
    const alreadyNoted = /^Continue from the last completed step\./.test(lastUser) ||
      /\[claude-roster\]/.test(lastUser) && /(account limit|账号额度中断)/.test(lastUser);
    const resumeNote = t(
      '[claude-roster] The previous turn was interrupted by an account limit. Continue the same task from the current state; check what already happened before repeating any step.',
      '[claude-roster] 上一回合因账号额度中断。请从当前状态继续同一任务，先检查已经完成了什么，不要重复已完成的步骤。'
    );
    const args = resume
      ? ['--resume', resume, ...(resumeCompleted || !autoContinue || alreadyNoted ? [] : [resumeNote])]
      : firstArgs;
    if (resume) {
      recordLastSession(name, {
        session_id: basename(resume, '.jsonl'),
        transcript_path: resume,
        cwd: sessionCwd(resume) || process.cwd(),
      });
    }
    const meta = readAccountsInfo()[name] || {};
    const display = meta.prefix || meta.email || name;
    const plan = meta.plan || meta.planLabel ? ` · ${planLabel(meta.plan || meta.planLabel)}` : '';
    showHud(name, display, plan, choice.usage, shared, previousName);
    closing = false;
    highUsage = null;
    accountInvalid = false;

    child = spawnAccount(name, args, {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: {
        CLAUDE_ROSTER_ROOT: root,
        CLAUDE_ROSTER_EVENT_DIR: runDir,
        CLAUDE_ROSTER_ACCOUNT_NAME: name,
        CLAUDE_ROSTER_THRESHOLD: String(threshold5),
        CLAUDE_ROSTER_WEEKLY_THRESHOLD: String(threshold7),
      },
    });
    child.on('error', e => fail(t(`Failed to start: ${e.message}`, `启动失败: ${e.message}`)));
    child.on('exit', async (code, signal) => {
      child = null;
      stopLeaseTimer();
      await releaseLease(name);
      if (aborting) return finish(143);
      drainEvents();
      if (!pending) return finish(code ?? (signal ? 1 : 0));

      const event = pending;
      pending = null;
      const windows = highUsage ? [
        [highUsage.five_hour, highUsage.five_hour_reset_at, threshold5],
        [highUsage.seven_day, highUsage.seven_day_reset_at, threshold7],
      ] : [];
      const resets = windows
        .filter(([used, at, limit]) => Number(used) >= limit && Number.isFinite(Number(at)) && Number(at) * 1000 > Date.now())
        .map(([, at]) => Number(at) * 1000);
      const invalid = event.reason === '订阅已失效' || event.reason === '订阅或登录状态失效';
      const until = invalid ? Date.now() + 30 * 60 * 1000
        : resets.length ? Math.max(...resets)
        : event.reason === '限额错误' ? Date.now() + 5 * 60 * 1000
        : Date.now() + 30 * 1000;
      cooldown.set(name, until);
      await setCooldown(name, until, event.reason);
      logEvent({ event: 'switch', from: name, reason: event.reason, until });

      let path = event.transcript_path;
      if (typeof path !== 'string' || !path.startsWith('/') || !existsSync(path)) {
        path = readLastSession(name)?.transcript_path;
      }
      if (typeof path !== 'string' || !path.startsWith('/') || !existsSync(path)) {
        note(t('Limit event has no resumable transcript; continuing as a new session', '限额事件缺少可恢复的 transcript，改为新会话继续'));
        logEvent({ event: 'resume_missing', account: name });
        resume = null;
        resumeCompleted = false;
      } else {
        resume = path;
        resumeCompleted = !!event.completed;
      }
      preferred = null;
      start();
    });
  }

  process.on('SIGINT', () => { pending = null; if (child) child.kill('SIGINT'); else finish(130); });
  process.on('SIGTERM', () => { aborting = true; pending = null; if (child) child.kill('SIGTERM'); else finish(143); });
  process.on('SIGHUP', () => { aborting = true; pending = null; if (child) child.kill('SIGHUP'); else finish(129); });
  process.on('exit', () => releaseLeaseSync(currentName));
  usageTimer = setInterval(() => {
    if (currentName) refreshUsage(currentName, 10 * 60 * 1000).catch(() => {});
  }, 10 * 60 * 1000);
  start();
} else {
  const showAllHelp = process.argv.slice(2).includes('--all');
  const fullHelp = t(`${prog} — multi-account roster for Claude official subscriptions

Start:
  ${prog}                        auto-switch session (default)
  ${prog} --account alice ...     start from a specific account; still fails over
  ${prog} --resume <id|path>     resume a specific session
  ${prog} --resume-last          resume the most recent roster session
  ${prog} --resume               current account's session picker

Accounts (one flat pool; each name is the email prefix):
  ${prog} login [--browser]      sign in and add the account automatically
  ${prog} login <name>           re-authenticate an existing account
  ${prog} accounts               list accounts
  ${prog} status [--brief]       email / plan / usage / cooldown
  ${prog} limits                 quota table (account / 5h / 7d / reset / state)
  ${prog} dashboard [--once] [--interval 5] [--json]  live quota view
  ${prog} usage [--in-use] [--account NAME] [--quiet] [--json] [--max-age seconds]
  ${prog} usage --in-use --print-accounts
  ${prog} stats [--days 7] [--account NAME] [--json]  token telemetry

Sessions:
  ${prog} sessions [--json] [-n N] [--all] [--cwd PATH]
  ${prog} panes [--json] [--all]  tmux Claude panes -> transcripts
  ${prog} adopt <id|jsonl> [--account NAME]
  ${prog} prepare [cwd]          pre-trust/onboarding for all accounts
  ${prog} session install|remove [--config DIR]  /roster in any Claude session

Diagnostics:
  ${prog} doctor [--fix]         check and repair hooks/statusline/trust
  ${prog} log [-n N] [--json]

Environment:
  CLAUDE_ROSTER_ACCOUNT=work
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=90
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=90
  CLAUDE_ROSTER_LANG=en|zh
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1  0 = resume without the automatic continue prompt

Scope: this is an account manager, not a limit bypass. It only rotates among your own
subscriptions and never creates, shares, or extends one. Follow Anthropic's terms.

Single account without the roster: ~/bin/claude-official.sh`, `${prog} — 官方 Claude 多账号池

启动:
  ${prog}                        自动切换启动（默认）
  ${prog} --account alice ...     从指定账号开始，仍会自动 failover
  ${prog} --resume <id|path>     续指定会话
  ${prog} --resume-last          续最近一次 roster 会话（精确 transcript）
  ${prog} --resume               打开当前账号的会话选择器

账号（一个扁平池；账号名就是邮箱前缀）:
  ${prog} login [--browser]      登录并自动添加账号
  ${prog} login <账号名>         重新登录已有账号
  ${prog} accounts               列出账号
  ${prog} status [--brief]       邮箱/订阅/用量/冷却
  ${prog} limits                 配额表（账号/5h/7d/reset/状态）
  ${prog} dashboard [--once] [--interval 5] [--json]  实时配额看板
  ${prog} usage [--in-use] [--account 账号名] [--quiet] [--json] [--max-age 秒]  刷新用量
  ${prog} usage --in-use --print-accounts  只列出在用账号
  ${prog} stats [--days 7] [--account 账号名] [--json]  token 用量统计

会话:
  ${prog} sessions [--json] [-n N] [--all] [--cwd PATH]
  ${prog} panes [--json] [--all]  tmux 中运行中的 Claude → 会话路径
  ${prog} adopt <id|jsonl> [--account 账号名]
  ${prog} prepare [cwd]          预置所有账号的 trust/onboarding（切号不弹窗）

诊断:
  ${prog} doctor [--fix]        检查并自动修复 hooks/statusline/trust
  ${prog} log [-n N] [--json]

环境变量:
  CLAUDE_ROSTER_ACCOUNT=work          起始账号
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=90           5h 切走阈值
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=90    7d 切走阈值
  CLAUDE_ROSTER_LANG=en|zh             界面语言
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1      0 = 自动续会话时不注入继续提示
  CLAUDE_ROSTER_BLOCK_COLOR=cyan|blue|green|gray|off  /roster block text

声明: 本工具是账号管理器，不是解除额度限制的手段。只在你自己拥有的订阅之间轮换，
不会创建、共享或延长任何订阅；请遵守 Anthropic 的服务条款。

固定单账号、不走 pool: ~/bin/claude-official.sh`);
  if (showAllHelp) {
    console.log(fullHelp);
  } else {
    console.log(t(`${prog} — your own Claude subscriptions, one continuous session

  ${prog}                        start; switches accounts when one hits a limit
  ${prog} login                  add an account (named after the email prefix)
  ${prog} accounts               accounts, quota, cooldown
  ${prog} --account alice --resume <id|path>   pin an account or resume

In a session: /roster status · /roster switch <name> · /roster help

Advanced commands, flags, and environment: ${prog} help --all
Scope: account manager, not a limit bypass; only your own subscriptions.`, `${prog} — 用你自己的多个订阅，保持一个会话不断

  ${prog}                        启动；额度用尽时自动换账号
  ${prog} login                  添加账号（自动用邮箱前缀命名）
  ${prog} accounts               账号、额度、冷却
  ${prog} --account alice --resume <id|path>   指定账号或续会话

会话内：/roster status · /roster switch <账号> · /roster help

高级命令、参数和环境变量：${prog} help --all
声明：账号管理器，不是解除额度限制；只在你自己的订阅之间轮换。`));
  }
  if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
}
