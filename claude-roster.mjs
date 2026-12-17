#!/usr/bin/env node
// claude-roster — multi-account supervisor for Claude Code official subscriptions.
//
// Claude Code owns every OAuth login. This tool keeps one CLAUDE_CONFIG_DIR per
// account, picks a usable account, and fails over at turn boundaries by resuming
// the exact transcript path reported by Claude Code's hooks.
//
// Commands: login | accounts | status | sessions | adopt | doctor | log | run (default)
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, cpSync, createReadStream, existsSync,
  linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface as createReadline } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

// Pre-rename shells and scripts may still export CLAUDE_POOL_*; mirror those
// onto the current CLAUDE_ROSTER_* names before anything reads the environment.
for (const key of Object.keys(process.env)) {
  if (!key.startsWith('CLAUDE_POOL_')) continue;
  const alias = `CLAUDE_ROSTER_${key.slice('CLAUDE_POOL_'.length)}`;
  if (process.env[alias] === undefined) process.env[alias] = process.env[key];
}

const here = dirname(fileURLToPath(import.meta.url));
const self = fileURLToPath(import.meta.url);
// Existing installs keep their data under ~/.claude-pool until it is migrated;
// new installs use ~/.claude-roster. Never mix the two.
const homeRoot = (() => {
  const current = join(homedir(), '.claude-roster');
  const legacy = join(homedir(), '.claude-pool');
  return existsSync(current) || !existsSync(legacy) ? current : legacy;
})();
const root = resolve(process.env.CLAUDE_ROSTER_ROOT || homeRoot);
const defaultWrapper = join(here, 'claude-official.sh');
const wrapper = process.env.CLAUDE_ROSTER_WRAPPER
  ? resolve(process.env.CLAUDE_ROSTER_WRAPPER)
  : (existsSync(defaultWrapper) ? defaultWrapper : null);
const hasWrapper = !!wrapper && existsSync(wrapper);
const isWin = process.platform === 'win32';
const claudeBin = process.env.CLAUDE_ROSTER_CLAUDE_BIN || (isWin ? 'claude.cmd' : 'claude');
const hook = join(here, 'claude-roster-hook.mjs');
const statusline = join(here, 'claude-roster-statusline.mjs');
const legacyHooks = new Set([
  join(here, 'claude-pool-hook.mjs'),
  join(here, 'claude-pool-hook.sh'),
  join(here, 'claude-roster-hook.sh'),
]);
const legacyHookPattern = /[\\/]claude-(?:pool|roster)-hook\.(?:mjs|sh)$/;
const legacyStatusline = join(here, 'claude-pool-statusline.py');

// Installed hooks must not point into an npx cache or a versioned Node prefix:
// those paths disappear after `npm cache clean`, a version bump, or an nvm
// switch, which would silently disable failover. Keep stable copies under the
// state root and reference those instead.
const runtimeRoot = join(root, 'runtime');
let runtimeReady = null;
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
// Hooks and the statusline run from Claude Code's environment. On servers and
// minimal containers `node` is often not in PATH (the launcher uses an absolute
// path), so a `#!/usr/bin/env node` script silently fails and no events reach
// the supervisor. Generate a tiny /bin/sh wrapper that pins the running Node
// binary, and point settings at that wrapper instead.
function runtimePaths() {
  if (runtimeReady) return runtimeReady;
  const files = [
    [hook, join(runtimeRoot, basename(hook))],
    [statusline, join(runtimeRoot, basename(statusline))],
    [self, join(runtimeRoot, basename(self))],
  ];
  try {
    ensureDir(runtimeRoot);
    const resolved = [];
    for (const [src, dst] of files) {
      const source = readFileSync(src);
      let same = false;
      try { same = source.equals(readFileSync(dst)); } catch { /* missing */ }
      if (!same) {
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
      if (isWin) { resolved.push(dst); continue; }
      const wrapper = dst.replace(/\.mjs$/, '.sh');
      const content = `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(dst)} "$@"\n`;
      let current = null;
      try { current = readFileSync(wrapper, 'utf8'); } catch { /* missing */ }
      if (current !== content) {
        const tmp = `${wrapper}.tmp-${process.pid}`;
        writeFileSync(tmp, content, { mode: 0o755 });
        chmodSync(tmp, 0o755);
        renameSync(tmp, wrapper);
      }
      resolved.push(wrapper);
    }
    runtimeReady = { hook: resolved[0], statusline: resolved[1], self: resolved[2] };
  } catch (error) {
    // Visible in doctor/debug; a silent fallback would leave hooks pointing at
    // an npx/versioned path that disappears on upgrade.
    if (process.env.CLAUDE_ROSTER_DEBUG === '1') note(`runtime copy failed: ${error.message}`);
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
const configFile = join(root, 'config.json');
const stateFile = join(root, 'state.json');
const stateLock = join(root, '.state.lock');
const lastSessionFile = join(root, 'last-session.json');
const accountsInfoFile = join(root, 'accounts-info.json');
const lastSessionDir = join(root, 'last-session');
const usageDir = join(root, 'usage');
const logDir = join(root, 'logs');
const logFile = join(logDir, 'pool.log');
const commandNames = new Set(['login', 'accounts', 'limits', 'status', 'usage', 'proxy', 'remove', 'rm', 'rename', 'run', 'sync', 'sessions', 'panes', 'adopt', 'doctor', 'prepare', 'dashboard', 'stats', 'log', 'session', 'pi', 'help', '--help']);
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
function toolVersion() {
  const dirs = [here];
  try {
    const realDir = dirname(realpathSync(self));
    if (!dirs.includes(realDir)) dirs.push(realDir);
  } catch { /* ignore */ }
  const candidates = dirs.flatMap(dir => [join(dir, 'package.json'), join(dir, 'release', 'claude-roster', 'package.json')]);
  for (const file of candidates) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8')).version;
      if (version) return version;
    } catch { /* try the next location */ }
  }
  return 'dev';
}
if (!sessionHookMode && ['--version', '-v', 'version'].includes(process.argv[2])) {
  console.log(`${prog} ${toolVersion()}`);
  process.exit(0);
}
const lang = (() => {
  const explicit = String(process.env.CLAUDE_ROSTER_LANG || '').toLowerCase();
  if (explicit.startsWith('zh')) return 'zh';
  if (explicit.startsWith('en')) return 'en';
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
  return String(locale).toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (en, zh) => lang === 'zh' ? zh : en;

// Consistent `-h` / `--help` across every subcommand (exit 0, no side effects).
if (!sessionHookMode && !['run', 'help', '--help', 'login', 'proxy', 'pi'].includes(cmd) &&
    process.argv.slice(3).some(arg => arg === '--help' || arg === '-h')) {
  const subHelp = {
    accounts: t(
      `Usage: ${prog} accounts [--cached] [--brief] [--paths] [--json]\n\nList all accounts with plan, 5h/7d quota, reset times, and status.`,
      `用法: ${prog} accounts [--cached] [--brief] [--paths] [--json]\n\n列出所有账号的订阅等级、5h/7d 用量、重置时间与状态。`),
    limits: t(
      `Usage: ${prog} limits [--cached] [--json]\n\nShow the quota table for all configured accounts.`,
      `用法: ${prog} limits [--cached] [--json]\n\n显示全部已配置账号的配额表。`),
    status: t(
      `Usage: ${prog} status [--brief] [--cached]\n\nShow per-account auth status, quota, and cooldown.`,
      `用法: ${prog} status [--brief] [--cached]\n\n显示每个账号的登录状态、用量与冷却信息。`),
    usage: t(
      `Usage: ${prog} usage [--in-use] [--account NAME] [--max-age SEC] [--quiet] [--json]\n\nRefresh usage from Anthropic's OAuth usage endpoint.\nWith --json, per-account failures include an "error" field and the command exits 0.`,
      `用法: ${prog} usage [--in-use] [--account 账号] [--max-age 秒] [--quiet] [--json]\n\n刷新 OAuth 用量缓存；--json 模式下逐账号返回 ok/error 且整条命令退出码为 0。`),
    rename: t(
      `Usage: ${prog} rename <account> <new-name>\n\nRename an account and migrate its profile dir, Keychain, state, usage, session origins, last-session pointers, and proxy binding.`,
      `用法: ${prog} rename <原账号> <新名称>\n\n重命名账号并同步迁移目录、Keychain、state、usage、会话归属、last-session 指针与独立代理配置。`),
    remove: t(
      `Usage: ${prog} remove <account>\n\nRemove an account and delete its local profile, credentials, usage cache, and proxy binding.`,
      `用法: ${prog} remove <账号>\n\n移除账号并清理本地目录、凭证、用量缓存与代理绑定。`),
    rm: t(
      `Usage: ${prog} rm <account>  (alias for remove)`,
      `用法: ${prog} rm <账号>（remove 别名）`),
    dashboard: t(
      `Usage: ${prog} dashboard [--once] [--interval SEC] [--json]\n\nLive terminal quota dashboard backed by local cache.`,
      `用法: ${prog} dashboard [--once] [--interval 秒] [--json]\n\n实时终端配额看板（读取本地缓存）。`),
    stats: t(
      `Usage: ${prog} stats [--days N] [--account NAME] [--json] [--quiet]\n\nAggregate token telemetry from local session transcripts.`,
      `用法: ${prog} stats [--days 天数] [--account 账号] [--json] [--quiet]\n\n按配置目录汇总本地会话的 token 消耗。`),
    sessions: t(
      `Usage: ${prog} sessions [-n N] [--all] [--cwd PATH] [--json]\n\nList recent Claude Code sessions across all accounts for a project.`,
      `用法: ${prog} sessions [-n 数量] [--all] [--cwd 路径] [--json]\n\n列出当前项目在所有账号下的最近会话。`),
    sync: t(
      `Usage: ${prog} sync [--account NAME]\n\nRefresh cross-account session hard links so native /resume sees every session.`,
      `用法: ${prog} sync [--account 账号]\n\n刷新跨账号会话硬链接，让原生 /resume 看到全部会话。`),
    adopt: t(
      `Usage: ${prog} adopt <session-id|jsonl-path> [--account NAME]\n\nCopy an existing transcript into a target account.`,
      `用法: ${prog} adopt <session-id|jsonl路径> [--account 账号]\n\n把已有会话导入到目标账号目录。`),
    panes: t(
      `Usage: ${prog} panes [--all] [--json]\n\nMap running tmux Claude panes to their accounts and transcript files.`,
      `用法: ${prog} panes [--all] [--json]\n\n列出 tmux 中运行的 Claude pane 及其对应的账号与 transcript。`),
    prepare: t(
      `Usage: ${prog} prepare [cwd]\n\nPre-seed project trust, onboarding, and bypass settings across all accounts.`,
      `用法: ${prog} prepare [目录]\n\n为所有账号预置指定目录的 trust、onboarding 与 bypass 状态。`),
    doctor: t(
      `Usage: ${prog} doctor [--fix]\n\nVerify proxies, accounts, credentials, and hooks; pass --fix to auto-repair.`,
      `用法: ${prog} doctor [--fix]\n\n检查代理、账号、凭证与 hooks；加 --fix 自动修复。`),
    log: t(
      `Usage: ${prog} log [-n N] [--json]\n\nShow recent switch, cooldown, and selection events.`,
      `用法: ${prog} log [-n 条数] [--json]\n\n查看最近的选号、冷却与切号日志。`),
    session: t(
      `Usage: ${prog} session install|remove [--config DIR]\n\nInstall or remove in-session /roster commands for any Claude Code config dir.`,
      `用法: ${prog} session install|remove [--config 目录]\n\n为任意 Claude Code 配置目录安装或移除会话内 /roster 命令。`),
  };
  console.log(subHelp[cmd] || `Usage: ${prog} ${cmd} [options]`);
  process.exit(0);
}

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
    const mode = String(process.env.CLAUDE_ROSTER_ROSTER_COLOR || 'gray').toLowerCase();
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
    const account = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(configDir)?.[1]) ||
      process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '';

    if (sub === 'help') {
      const help = t(
`claude-roster in-session commands
  /roster status                 account / plan / 5h / 7d / cooldown
  /roster limits                 quota table
  /roster usage                  refresh usage in background; show cached status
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
  /roster usage                  后台刷新用量，先显示缓存状态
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
      // A full multi-account refresh can exceed Claude Code's hook timeout.
      // Refresh in the background and answer immediately with cached values.
      try {
        const refresh = spawn(process.execPath, [self, 'usage', '--quiet', '--max-age', '300'], {
          detached: true, stdio: 'ignore', env: process.env,
        });
        refresh.unref();
      } catch { /* status below is still useful */ }
      block(t(`Refreshing usage in the background; showing cached values.\n${runCli(['status', '--brief', '--cached'])}`,
        `正在后台刷新用量；先显示缓存值。\n${runCli(['status', '--brief', '--cached'])}`));
      return;
    }
    if (sub === 'stats') {
      const days = /^\d+$/.test(parts[0] || '') ? parts[0] : '7';
      block(runCli(['stats', '--days', days]));
      return;
    }
    if (sub === 'doctor') { block(runCli(['doctor'], 35_000)); return; }
    if (sub === 'fix') { block(runCli(['doctor', '--fix'], 35_000)); return; }
    if (sub === 'accounts') { block(runCli(['accounts', '--cached'])); return; }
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
      // Poll briefly for the official `claude auth login` to print its URL.
      // The child keeps running after this hook returns; the browser callback
      // writes the new credentials without another model turn.
      const startedWait = Date.now();
      const pollLoginUrl = () => {
        let log = '';
        try { log = readFileSync(logFile, 'utf8'); } catch { /* ignore */ }
        const url = (log.match(/https:\/\/[^\s"'<>]+/g) || [])
          .find(value => value.includes('oauth/authorize')) || '';
        if (!url && Date.now() - startedWait < 4000) {
          setTimeout(pollLoginUrl, 200);
          return;
        }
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
      };
      setTimeout(pollLoginUrl, 300);
      return;
    }
    if (sub === 'switch') {
      const target = parts[0];
      if (!target) { block(t('Usage: /roster switch <account>', '用法：/roster switch <账号>')); return; }
      const resolved = resolveAccount(target, configuredAccounts());
      if (!resolved) {
        block(t(`Unknown account: ${target}\nUse /roster accounts to see accounts.`, `未知账号：${target}\n用 /roster accounts 查看账号。`));
        return;
      }
      if (resolved === account) { block(t(`Already using ${accountAlias(resolved)}.`, `当前就是 ${accountAlias(resolved)}。`)); return; }
      const displayTarget = accountAlias(resolved);
      const transcript = event.transcript_path || '(current transcript)';
      block(t(
`To switch now:
  1. /exit
  2. ${prog} --account ${displayTarget} --resume ${transcript}

The same conversation continues from the exact transcript.`,
`现在切到 ${displayTarget}：
  1. /exit
  2. ${prog} --account ${displayTarget} --resume ${transcript}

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
function readConfig() {
  const raw = readJson(configFile, null);
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const accountProxies = data.accountProxies && typeof data.accountProxies === 'object' && !Array.isArray(data.accountProxies)
    ? { ...data.accountProxies }
    : {};
  return {
    proxy: typeof data.proxy === 'string' && data.proxy.trim() ? data.proxy.trim() : null,
    accountProxies,
    noProxy: typeof data.noProxy === 'string' ? data.noProxy.trim() : '',
  };
}
function writeConfig(config) {
  const out = {};
  if (config.proxy) out.proxy = config.proxy;
  if (config.accountProxies && Object.keys(config.accountProxies).length) out.accountProxies = config.accountProxies;
  if (config.noProxy) out.noProxy = config.noProxy;
  writeJsonAtomic(configFile, out);
}
function validProxyUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return ['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'].includes(parsed.protocol) && !!parsed.hostname;
  } catch { return false; }
}
function proxyForAccount(name = null, { forUsage = false } = {}) {
  const cfg = readConfig();
  if (name && cfg.accountProxies[name]) return { url: cfg.accountProxies[name], source: 'account' };
  if (forUsage && process.env.CLAUDE_ROSTER_USAGE_PROXY) return { url: process.env.CLAUDE_ROSTER_USAGE_PROXY, source: 'env' };
  if (process.env.CLAUDE_ROSTER_PROXY) return { url: process.env.CLAUDE_ROSTER_PROXY, source: 'env' };
  if (process.env.CC_OFFICIAL_PROXY) return { url: process.env.CC_OFFICIAL_PROXY, source: 'env' };
  if (cfg.proxy) return { url: cfg.proxy, source: 'config' };
  const wp = wrapperProxy();
  if (wp) return { url: wp, source: 'wrapper' };
  const ambient = process.env.HTTPS_PROXY || process.env.https_proxy || null;
  if (ambient) return { url: ambient, source: 'ambient' };
  return { url: null, source: null };
}
let scriptBinChecked = null;
function hasScriptBin() {
  if (scriptBinChecked !== null) return scriptBinChecked;
  if (isWin || !['darwin', 'linux'].includes(process.platform)) {
    scriptBinChecked = false;
    return false;
  }
  try {
    execFileSync('which', ['script'], { stdio: 'ignore', timeout: 2000 });
    scriptBinChecked = true;
  } catch {
    scriptBinChecked = false;
  }
  return scriptBinChecked;
}
function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, ' ');
}
function detectPtyLimitDialog(rawText) {
  const clean = stripAnsi(rawText).replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  // A real blocking limit dialog sits at the bottom of the terminal screen, not
  // buried hundreds of characters above continued code/prose output.
  const tail = clean.slice(-400);
  const hasResetOrAction = /resets?\s+(?:at\s+)?\d|continuing automatically(?:\s+at)?|extra usage|upgrade your plan|switch to|wait until/i.test(tail);
  if (/you['’]ve hit your (?:5-?hour|7-?day|weekly|session|opus|sonnet|claude)?\s*limit/i.test(tail) && hasResetOrAction) {
    return 'hit_limit_dialog';
  }
  if (/usage limit reached/i.test(tail) && hasResetOrAction) {
    return 'usage_limit_dialog';
  }
  if (/rate limit exceeded/i.test(tail) && /resets?\s+(?:at\s+)?\d|continuing automatically|try again in|please wait/i.test(tail)) {
    return 'rate_limit_dialog';
  }
  return null;
}
function spawnAccount(name, args, options = {}) {
  const { stdio = 'inherit', env = {}, cwd = root, useWrapper = true, ptyLog = null } = options;
  const cfg = readConfig();
  const resolvedProxy = proxyForAccount(name);
  const proxyEnv = {};
  if (resolvedProxy.url && ['account', 'config', 'env'].includes(resolvedProxy.source)) {
    Object.assign(proxyEnv, {
      CC_OFFICIAL_PROXY: resolvedProxy.url,
      HTTP_PROXY: resolvedProxy.url,
      HTTPS_PROXY: resolvedProxy.url,
      ALL_PROXY: resolvedProxy.url,
      http_proxy: resolvedProxy.url,
      https_proxy: resolvedProxy.url,
      all_proxy: resolvedProxy.url,
    });
    const noProxyParts = [
      process.env.NO_PROXY || process.env.no_proxy || '',
      cfg.noProxy || '',
      '127.0.0.1', 'localhost', '::1',
    ].filter(Boolean);
    const noProxy = [...new Set(noProxyParts.join(',').split(',').map(s => s.trim()).filter(Boolean))].join(',');
    proxyEnv.NO_PROXY = noProxy;
    proxyEnv.no_proxy = noProxy;
  }
  const base = {
    ...process.env,
    ...proxyEnv,
    CLAUDE_CONFIG_DIR: profile(name),
    CC_OFFICIAL_CONFIG_DIR: profile(name),
    CLAUDE_ROSTER_INNER: '1',
    ...env,
  };
  // The pool account's Keychain OAuth credential must be the only auth source.
  // A token inherited from a relay/API-key shell makes Claude show "both
  // claude.ai and a managed key set" and can route around the subscription.
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    delete base[key];
  }
  if (ptyLog && stdio === 'inherit') {
    const targetCmd = hasWrapper && useWrapper
      ? ['/bin/bash', wrapper, ...args]
      : [claudeBin, ...args];
    const realTty = !!process.stdin.isTTY && !!process.stdout.isTTY;
    if (realTty && hasScriptBin()) {
      if (process.platform === 'darwin') {
        return spawn('script', ['-q', '-F', ptyLog, ...targetCmd], { stdio: 'inherit', cwd, env: base });
      }
      if (process.platform === 'linux') {
        const cmdLine = targetCmd.map(shQuote).join(' ');
        return spawn('script', ['-q', '-f', '-e', '-c', cmdLine, ptyLog], { stdio: 'inherit', cwd, env: base });
      }
    }
    // Non-TTY fallback (used by CLAUDE_ROSTER_PTY=force in headless/CI tests):
    // tee child stdout/stderr both to the terminal and to ptyLog.
    const tee = hasWrapper && useWrapper
      ? spawn('/bin/bash', [wrapper, ...args], { stdio: ['inherit', 'pipe', 'pipe'], cwd, env: base })
      : spawn(claudeBin, args, { stdio: ['inherit', 'pipe', 'pipe'], cwd, env: base, shell: isWin });
    const record = chunk => {
      try { writeFileSync(ptyLog, chunk, { flag: 'a', mode: 0o600 }); } catch { /* best effort */ }
    };
    tee.stdout?.on('data', chunk => { process.stdout.write(chunk); record(chunk); });
    tee.stderr?.on('data', chunk => { process.stderr.write(chunk); record(chunk); });
    return tee;
  }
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
  if (!names.length) {
    fail(t(
      `No accounts yet. Quick start:\n  1. ${prog} login                     # add your first Claude subscription\n  2. ${prog} proxy set http://...      # optional: configure a proxy\n  3. ${prog}                           # start with automatic failover`,
      `还没有账号。快速开始：\n  1. ${prog} login                     # 登录并添加第一个官方订阅账号\n  2. ${prog} proxy set http://...      # 可选：配置代理\n  3. ${prog}                           # 启动并自动切换`
    ));
  }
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
async function finalizeNewAccount(pending, options = {}) {
  const status = await readAuthStatus(pending);
  const email = status?.email || '';
  if (!status?.loggedIn || !email) {
    if (!options.preserveProfile) {
      rmSync(profile(pending), { recursive: true, force: true });
      process.exitCode = 1;
    }
    console.error(t('Login ended without an account email; nothing was saved.', '登录结束但未读取到账号邮箱，未保存。'));
    return false;
  }
  // Claude Code on macOS keys its Keychain item by a hash of
  // CLAUDE_CONFIG_DIR. Read the credential while the temporary directory still
  // exists, then copy it to the final account's Keychain entry after the rename.
  const oauth = credentialsFor(pending);
  const duplicate = Object.entries(readAccountsInfo()).find(([name, meta]) =>
    meta?.email && String(meta.email).toLowerCase() === email.toLowerCase() &&
    configuredAccounts().includes(name));

  if (!oauth?.accessToken) {
    // Claude Code completed the login but we cannot read the credential (locked
    // Keychain, unknown store name, transient security failure). Keep the
    // temporary profile so the token is not lost; a retry can still read it.
    try { writeJsonAtomic(pendingLoginFile(), { pending, at: Date.now() }); } catch { /* best effort */ }
    console.error(t(`Signed in, but could not read the new credential; nothing was added. Re-run ${prog} login to retry.`,
      `登录成功，但未能读取新账号凭证；未添加账号。请重新运行 ${prog} login 重试。`));
    process.exitCode = 1;
    return false;
  }

  if (duplicate) {
    const [existingName] = duplicate;
    if (!saveOAuth(existingName, oauth)) {
      // Preserve the fresh credential: the pending profile and its Keychain
      // item are the only good copy if the account's store could not be written.
      try { writeJsonAtomic(pendingLoginFile(), { pending, at: Date.now() }); } catch { /* best effort */ }
      console.error(t(`Signed in, but could not update ${existingName}'s credential store; nothing was changed. Re-run ${prog} login to retry.`,
        `登录成功，但无法写入 ${existingName} 的凭证存储；未做修改。请重新运行 ${prog} login 重试。`));
      process.exitCode = 1;
      return false;
    }
    rmSync(profile(pending), { recursive: true, force: true });
    forgetKeychain(pending);
    installHook(existingName);
    await rememberAccount(existingName, status);
    await refreshUsage(existingName, 0).catch(() => {});
    console.log(t(`Updated ${existingName} — ${email}`, `已更新 ${existingName} — ${email}`));
    return true;
  }

  const name = freeAccountName(emailPrefix(email));
  renameSync(profile(pending), profile(name));
  const saved = saveOAuth(name, oauth);
  if (saved) {
    forgetKeychain(pending);
  } else {
    // Keep the old Keychain item rather than deleting the only native copy.
    console.error(t(`Signed in ${name}, but could not write its Keychain item; Claude Code may ask you to sign in again. Run ${prog} login ${name} if it does.`,
      `已登录 ${name}，但无法写入 Keychain；Claude Code 可能要求重新登录。如遇此情况请运行 ${prog} login ${name}。`));
  }
  const names = configuredAccounts();
  if (!names.includes(name)) {
    names.push(name);
    writeJsonAtomic(accountsFile, names);
  }
  installHook(name);
  await rememberAccount(name, status);
  await refreshUsage(name, 0).catch(() => {});
  console.log(t(`Signed in ${name} — ${email}`, `已登录 ${name} — ${email}`));
  return true;
}
function pendingLoginFile() { return join(root, 'pending-login.json'); }
// A login whose credential could not be read keeps its temporary profile. On
// the next `login`, try to finish that one before starting a new OAuth flow.
async function recoverPendingLogin() {
  const record = readJson(pendingLoginFile(), null);
  const pending = record?.pending;
  if (!pending || !/^\.login-\d+-\d+$/.test(pending) || !existsSync(profile(pending))) return false;
  if (!credentialsFor(pending)?.accessToken) return false;
  // A transient `auth status` failure must not delete the profile we are
  // trying to recover; leave the record for the next attempt.
  const status = await readAuthStatus(pending);
  if (!status?.loggedIn || !status.email) return false;
  const saved = await finalizeNewAccount(pending, { preserveProfile: true });
  if (!saved) return false;
  try { rmSync(pendingLoginFile(), { force: true }); } catch { /* best effort */ }
  return true;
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
// Returns { ok, data }. ok=false means the file exists but is not valid JSON;
// callers must not overwrite it with a merged partial object.
function readJsonStrict(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch { return { ok: true, data: null }; }
  try { return { ok: true, data: JSON.parse(text) }; }
  catch { return { ok: false, data: null }; }
}
function writeJsonAtomic(path, value) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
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

async function withFileLock(lockPath, fn, { staleMs = 10_000, timeoutMs = 3000 } = {}) {
  ensureDir(dirname(lockPath));
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) { rmSync(lockPath, { force: true }); continue; }
      } catch { /* lock vanished */ }
      if (Date.now() - started > timeoutMs) throw new Error('lock timeout');
      await new Promise(r => setTimeout(r, 50));
    }
  }
  try { return await fn(); }
  finally { try { rmSync(lockPath, { force: true }); } catch { /* ignore */ } }
}
function withStateLock(fn) {
  return withFileLock(stateLock, fn, { staleMs: 10_000, timeoutMs: 3000 });
}
function withProfileLockSync(name, fn) {
  const lockPath = join(root, `.profile-${name}.lock`);
  ensureDir(root);
  const started = Date.now();
  let acquired = false;
  while (Date.now() - started < 1500) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') break;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10_000) { rmSync(lockPath, { force: true }); continue; }
      } catch { /* lock vanished */ }
      // Short synchronous backoff using Atomics.wait so concurrent startups
      // serialize profile config edits without busy-spinning.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } catch { break; }
    }
  }
  try { return fn(); }
  finally { if (acquired) { try { rmSync(lockPath, { force: true }); } catch { /* ignore */ } } }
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
    // A newer session may have taken the lease over; never extend someone else's.
    if (!ownsLease(state.accounts[name]?.lease)) return;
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
function isFiniteNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function validEpoch(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function usageApiUpdatedAt(usage) {
  if (!usage) return 0;
  const apiAt = Number(usage.api_updated_at);
  if (Number.isFinite(apiAt) && apiAt > 0) return apiAt;
  // Legacy API cache files written before api_updated_at existed.
  if (usage.source === 'api') {
    const legacy = Number(usage.updated_at);
    if (Number.isFinite(legacy) && legacy > 0) return legacy;
  }
  return 0;
}
function effectiveWindowUsage(pct, resetAt, nowSec = Date.now() / 1000) {
  if (!isFiniteNum(pct)) return null;
  const reset = validEpoch(resetAt);
  // Once a window's reset timestamp has passed, its old utilization is stale.
  if (reset !== null && reset <= nowSec) return 0;
  return pct;
}
function usageScore(usage) {
  if (!usage) return null;
  const nowSec = Date.now() / 1000;
  const values = [
    effectiveWindowUsage(usage.five_hour, usage.five_hour_reset_at, nowSec),
    effectiveWindowUsage(usage.seven_day, usage.seven_day_reset_at, nowSec),
  ].filter(isFiniteNum);
  return values.length ? Math.max(...values) : null;
}
function usageLimited(usage, threshold5, threshold7) {
  if (!usage) return false;
  const now = Date.now() / 1000;
  const five = isFiniteNum(usage.five_hour) ? usage.five_hour : null;
  const week = isFiniteNum(usage.seven_day) ? usage.seven_day : null;
  const fiveReset = validEpoch(usage.five_hour_reset_at);
  const weekReset = validEpoch(usage.seven_day_reset_at);
  return (five !== null && five >= threshold5 && (fiveReset === null || fiveReset > now)) ||
    (week !== null && week >= threshold7 && (weekReset === null || weekReset > now));
}
function usageCooldownUntil(usage, threshold5, threshold7, fallbackMs = 5 * 60 * 1000) {
  const now = Date.now();
  const resets = [];
  const fiveReset = validEpoch(usage?.five_hour_reset_at);
  const weekReset = validEpoch(usage?.seven_day_reset_at);
  if (isFiniteNum(usage?.five_hour) && usage.five_hour >= threshold5 && fiveReset !== null && fiveReset * 1000 > now) {
    resets.push(fiveReset * 1000);
  }
  if (isFiniteNum(usage?.seven_day) && usage.seven_day >= threshold7 && weekReset !== null && weekReset * 1000 > now) {
    resets.push(weekReset * 1000);
  }
  if (resets.length) return Math.max(...resets);
  return fallbackMs === null ? null : now + fallbackMs;
}
function usageLabel(usage) {
  if (!usage) return '';
  const parts = [];
  if (typeof usage.five_hour === 'number') parts.push(`5h ${Math.round(usage.five_hour)}%`);
  if (typeof usage.seven_day === 'number') parts.push(`7d ${Math.round(usage.seven_day)}%`);
  return parts.join(' · ');
}
async function inspectAccountFast(name) {
  const meta = readAccountsInfo()[name];
  const freshMeta = meta && meta.loggedIn === true &&
    Date.now() - Number(meta.updated_at || 0) < 24 * 3600 * 1000;
  if (freshMeta && !authError(name) && isPaidAccount({ loggedIn: true, planTier: meta.plan })) {
    const oauth = credentialsFor(name);
    if (oauth?.accessToken) {
      return {
        loggedIn: true,
        email: meta.email || '',
        planTier: meta.plan || '',
        subscriptionType: meta.plan || '',
        cached: true,
      };
    }
  }
  return inspectAccount(name);
}
async function rankAccountCandidates(names, { threshold5, threshold7, strategy, cooldown = new Map() }) {
  const state = readState();
  // Refresh accounts whose authoritative API usage is stale (>10m) and that
  // have local credentials, using non-blocking async curl with a bounded budget
  // so a slow proxy never stalls startup or failover.
  const maxApiAge = 10 * 60 * 1000;
  const refreshable = names.filter(name => {
    const until = Math.max(cooldown.get(name) || 0, Number(state.accounts?.[name]?.cooldown_until || 0));
    if (until > Date.now()) return false;
    const usage = readUsage(name);
    if (usageLimited(usage, threshold5, threshold7)) return false;
    if (usage && Date.now() - usageApiUpdatedAt(usage) < maxApiAge) return false;
    return !!credentialsFor(name)?.accessToken;
  });
  if (refreshable.length) {
    const budgetMs = 8_000;
    const deadline = Date.now() + budgetMs;
    await Promise.race([
      (async () => {
        for (let i = 0; i < refreshable.length; i++) {
          if (Date.now() >= deadline) break;
          if (i > 0) await new Promise(resolve => setTimeout(resolve, 200));
          await refreshUsage(refreshable[i], maxApiAge, { timeoutMs: Math.max(2000, deadline - Date.now()) }).catch(() => false);
        }
      })(),
      new Promise(resolve => setTimeout(resolve, budgetMs)),
    ]);
  }
  const checked = await Promise.all(names.map(async name => {
    const until = Math.max(cooldown.get(name) || 0, Number(state.accounts?.[name]?.cooldown_until || 0));
    if (until > Date.now()) return { name, skip: 'cooldown', until };
    const leased = leaseAlive(state.accounts?.[name]?.lease);
    const status = await inspectAccountFast(name);
    if (!status) return { name, skip: 'unknown', until: Date.now() + 30_000, leased };
    if (!isPaidAccount(status)) return { name, skip: 'not-paid', until: Date.now() + 30 * 60 * 1000, leased };
    const usage = readUsage(name);
    if (usageLimited(usage, threshold5, threshold7)) {
      return {
        name, skip: 'limited', leased, usage,
        until: usageCooldownUntil(usage, threshold5, threshold7),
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
      const av = validEpoch(a.usage?.seven_day_reset_at) ?? Infinity;
      const bv = validEpoch(b.usage?.seven_day_reset_at) ?? Infinity;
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
function keychainServices(name) {
  const hash = createHash('sha256').update(profile(name)).digest('hex').slice(0, 8);
  // Claude Code 2.1.33x probes "Claude Code-<hash>" first; older builds use
  // "Claude Code-credentials-<hash>". Keep both in sync.
  return [`Claude Code-${hash}`, `Claude Code-credentials-${hash}`];
}
function fallbackOAuthFile(name) { return join(profile(name), '.claude-roster-oauth.json'); }
function legacyFallbackOAuthFile(name) { return join(profile(name), '.claude-pool-oauth.json'); }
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
  const data = readJson(fallbackOAuthFile(name), null) || readJson(legacyFallbackOAuthFile(name), null);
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
// All credential stores for an account, in preference order for non-oauth
// fields: the current Keychain service, the legacy service, then a file store.
function readCredentialStores(name) {
  const stores = [];
  try {
    if (process.platform === 'darwin') {
      for (const service of keychainServices(name)) {
        try {
          const raw = execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
          }).trim();
          const data = JSON.parse(raw);
          if (data && typeof data === 'object') stores.push(data);
        } catch { /* try the next service name */ }
      }
    }
    const data = readJson(join(profile(name), '.credentials.json'), null);
    if (data && typeof data === 'object') stores.push(data);
  } catch { /* best effort */ }
  return stores;
}
function readCredentialStore(name) {
  const stores = readCredentialStores(name);
  if (!stores.length) return null;
  // Both services can exist after an upgrade; take the freshest token.
  const expiry = store => Number((store.claudeAiOauth || store).expiresAt || 0);
  return [...stores].sort((a, b) => expiry(b) - expiry(a))[0];
}
function credentialsFor(name) {
  const store = readCredentialStore(name);
  const primary = store ? (store.claudeAiOauth || store) : null;
  return newerOAuth(primary, readFallbackOAuth(name));
}
function forgetKeychain(name) {
  if (process.platform !== 'darwin') return;
  for (const service of keychainServices(name)) {
    try {
      execFileSync('security', ['delete-generic-password', '-s', service], {
        stdio: 'ignore', timeout: 5000,
      });
    } catch { /* already absent */ }
  }
}
function saveOAuth(name, oauth, extraStores = []) {
  // Preserve sibling keys (mcpOAuth, pluginSecrets, organizationUuid, ...)
  // from every store. A 0.1.8 keychain item may be fresher than the current
  // service while carrying none of them, so merge across all of them and take
  // only claudeAiOauth from the rotated token.
  const stores = [...readCredentialStores(name), ...extraStores];
  const siblings = {};
  for (const store of stores) {
    for (const [key, value] of Object.entries(store)) {
      if (key !== 'claudeAiOauth' && !(key in siblings)) siblings[key] = value;
    }
  }
  const full = { ...siblings, claudeAiOauth: oauth };
  const payload = JSON.stringify(full);
  // The plaintext fallback must never contain Keychain-only secrets; it only
  // needs the rotated OAuth token.
  try { writeJsonAtomic(fallbackOAuthFile(name), { claudeAiOauth: oauth }); } catch { /* keychain below */ }
  let saved = false;
  if (process.platform === 'darwin') {
    // `security add ... -w` reads prompts through a 128-byte buffer and
    // silently truncates longer values; `security -i` also splits input at a
    // ~4096-byte line. Use `-i` with -X on stdin for normal payloads (no
    // truncation, token out of argv); for a merged store too large for one
    // line, fall back to argv -X (what Claude Code itself does), then rewrite
    // the item so a failed/partial -i write cannot leave corrupt JSON.
    const quote = value => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const hex = Buffer.from(payload, 'utf8').toString('hex');
    const username = userInfo().username;
    const account = quote(username);
    for (const service of keychainServices(name)) {
      try {
        const script = `add-generic-password -U -s ${quote(service)} -a ${account} -X ${hex}\n`;
        let wrote = false;
        if (script.length <= 3800) {
          try {
            execFileSync('security', ['-i'], {
              input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
            });
            wrote = true;
          } catch (error) {
            if (process.env.CLAUDE_ROSTER_DEBUG === '1') note(`[keychain] ${service} -i failed: ${error.message} ${String(error.stderr || '').trim()}`);
          }
        }
        if (!wrote) {
          execFileSync('security', [
            'add-generic-password', '-U', '-s', service, '-a', username, '-X', hex,
          ], { stdio: 'ignore', timeout: 5000 });
        }
        saved = true;
      } catch (error) {
        if (process.env.CLAUDE_ROSTER_DEBUG === '1') note(`[keychain] ${service}: ${error.message}`);
      }
    }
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
function usageProxy(name = null) {
  return proxyForAccount(name, { forUsage: true }).url;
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
function curlExecAsync(args, options = {}) {
  const configured = process.env.CLAUDE_ROSTER_CA_BUNDLE || process.env.CURL_CA_BUNDLE;
  const withCA = (list, ca) => [...list.slice(0, -1), '--cacert', ca, list[list.length - 1]];
  const runOnce = list => new Promise((resolve, reject) => {
    execFile('curl', list, {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 20_000,
      ...options,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  return runOnce(configured ? withCA(args, configured) : args).catch(async error => {
    if (error?.code !== 60 && error?.status !== 60) throw error;
    const candidates = [
      '/opt/conda/ssl/cacert.pem',
      '/opt/conda/envs/jupyter/ssl/cacert.pem',
      '/etc/ssl/certs/ca-certificates.crt',
    ];
    for (const ca of candidates) {
      if (!existsSync(ca)) continue;
      try { return await runOnce(withCA(args, ca)); }
      catch (retryError) {
        if (retryError?.code !== 60 && retryError?.status !== 60) throw retryError;
      }
    }
    throw error;
  });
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
  for (let attempt = 0; attempt < 2 && !locked; attempt++) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      locked = true;
    } catch {
      // A killed process can leave the lock behind; clear it after a minute and
      // immediately retry acquiring it instead of waiting on a dead owner.
      let cleared = false;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) {
          rmSync(lock, { force: true });
          cleared = true;
        }
      } catch { cleared = true; }
      if (cleared && attempt === 0) continue;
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
  }
  try {
    // If another live Claude Code session owns this account, pause briefly and
    // re-read credentials before spending a single-use refresh token, in case
    // Claude Code itself is mid-rotation.
    if (leaseAlive(readState().accounts?.[name]?.lease)) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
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
      const proxy = usageProxy(name);
      if (proxy) args.push('--proxy', proxy);
      args.push(OAUTH_TOKEN_URL);
      if (debug) note(`[oauth] ${name}: POST token endpoint proxy=${proxy || '(none)'}`);
      const out = await curlExecAsync(args, {
        encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30_000,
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
        if (data?.error && /^(invalid_grant|invalid_token|unauthorized|account_on_hold|access_denied|oauth_org_not_allowed)$/i.test(String(data.error))) {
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

async function requestUsage(token, proxy, timeoutMs = 12_000) {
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
    const maxSec = String(Math.max(2, Math.ceil(timeoutMs / 1000)));
    const args = ['-sS', '-m', maxSec, '-H', `@${header}`, '-w', '\n%{http_code}'];
    if (proxy) args.push('--proxy', proxy);
    args.push('https://api.anthropic.com/api/oauth/usage');
    const out = await curlExecAsync(args, {
      encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: Math.max(timeoutMs + 5000, 10_000),
    });
    const split = out.lastIndexOf('\n');
    const status = Number(out.slice(split + 1).trim());
    return { status: Number.isFinite(status) ? status : 0, body: out.slice(0, split) };
  } catch { return { status: 0, body: '' }; }
  finally { try { rmSync(header, { force: true }); } catch { /* ignore */ } }
}

async function refreshUsage(name, maxAgeMs = 0, options = {}) {
  const existing = readUsage(name, { allowStale: true });
  // Compare against the last authoritative API fetch (`api_updated_at`), NOT
  // `updated_at` which statusline touches every 5s with potentially stale data.
  if (maxAgeMs && existing && Date.now() - usageApiUpdatedAt(existing) < maxAgeMs) return true;

  let oauth = credentialsFor(name);
  if (!oauth?.accessToken) return false;
  if (oauthExpired(oauth)) {
    oauth = (await refreshOAuth(name, oauth)) || credentialsFor(name);
    if (!oauth?.accessToken || oauthExpired(oauth)) return false;
  }

  const proxy = usageProxy(name);
  const timeoutMs = Number(options.timeoutMs) || 12_000;
  let result = await requestUsage(oauth.accessToken, proxy, timeoutMs);
  if (process.env.CLAUDE_ROSTER_DEBUG === '1') {
    note(`[usage] ${name}: status=${result.status} body=${String(result.body).slice(0, 200)}`);
  }
  if (result.status === 401) {
    const refreshed = await refreshOAuth(name, oauth);
    oauth = refreshed || credentialsFor(name);
    if (!oauth?.accessToken) return false;
    result = await requestUsage(oauth.accessToken, proxy, timeoutMs);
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
    const now = Date.now();
    writeJsonAtomic(usageFile(name), {
      ...(existing?.session_id ? { session_id: existing.session_id } : {}),
      ...(existing?.transcript_path ? { transcript_path: existing.transcript_path } : {}),
      five_hour: numOrNull(data.five_hour?.utilization),
      seven_day: numOrNull(data.seven_day?.utilization),
      five_hour_reset_at: epoch(data.five_hour?.resets_at),
      seven_day_reset_at: epoch(data.seven_day?.resets_at),
      api_updated_at: now,
      updated_at: now,
      source: 'api',
    });
    clearAuthError(name);
    return true;
  } catch { return false; }
}

async function refreshStaleUsage(names, maxAgeMs = 30 * 60 * 1000) {
  // Sequential on purpose: the usage endpoint rate-limits parallel bursts.
  let fetched = 0;
  for (const name of names) {
    const existing = readUsage(name, { allowStale: true });
    if (existing && Date.now() - usageApiUpdatedAt(existing) < maxAgeMs) continue;
    if (fetched > 0) await new Promise(resolve => setTimeout(resolve, 1500));
    fetched++;
    await refreshUsage(name).catch(() => false);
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

// Claude Code's /resume only lists <config>/projects/<cwd>/*.jsonl, so with one
// config dir per account it silently hides every session created under another
// account. Mirror each known session into the launching account's project dir
// as a hard link: the picker sees one complete list, resuming through any link
// appends to the same inode, and memory/ stays per account. Link, don't copy —
// transcripts run to hundreds of MB.
const sessionOriginsFile = join(root, 'session-origins.json');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readSessionOrigins() {
  const data = readJson(sessionOriginsFile, null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}
function rememberSessionOrigin(origins, sessionId, account) {
  if (!sessionId || !account || origins[sessionId]) return false;
  origins[sessionId] = account;
  return true;
}
function sessionSourceRoots(name) {
  const roots = [];
  const official = join(homedir(), '.claude-official');
  if (existsSync(official)) roots.push({ label: 'official', dir: official });
  for (const other of configuredAccounts()) {
    if (other === name) continue;
    const dir = profile(other);
    if (existsSync(dir)) roots.push({ label: other, dir });
  }
  return roots;
}
// Hard links cannot cross filesystems; fall back to a copy in that rare case.
function mirrorFile(source, target) {
  try { linkSync(source, target); return true; }
  catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') return false;
    try { copyFileSync(source, target); chmodSync(target, 0o600); return true; }
    catch { return false; }
  }
}
function mirrorTree(source, target) {
  let created = 0;
  let entries;
  try { entries = readdirSync(source, { withFileTypes: true }); } catch { return created; }
  try { mkdirSync(target, { recursive: true, mode: 0o700 }); } catch { return created; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) { created += mirrorTree(from, to); continue; }
    if (!entry.isFile()) continue;
    if (existsSync(to)) continue;
    if (mirrorFile(from, to)) created++;
  }
  return created;
}
function linkSessionsInto(name, options = {}) {
  if (process.env.CLAUDE_ROSTER_SHARED_SESSIONS === '0') return 0;
  const targetProjects = join(profile(name), 'projects');
  const origins = readSessionOrigins();
  let originsChanged = false;
  let created = 0;
  const filterSlugs = Array.isArray(options.projectSlugs) && options.projectSlugs.length
    ? [...new Set(options.projectSlugs.filter(Boolean))]
    : null;
  for (const source of sessionSourceRoots(name)) {
    const projects = join(source.dir, 'projects');
    let slugs;
    if (filterSlugs) {
      slugs = filterSlugs.filter(slug => existsSync(join(projects, slug)));
    } else {
      try { slugs = readdirSync(projects); } catch { continue; }
    }
    for (const slug of slugs) {
      const from = join(projects, slug);
      let st;
      try { st = statSync(from); } catch { continue; }
      if (!st.isDirectory()) continue;
      // memory/ carries per-account auto-memory; do not merge it.
      try {
        for (const entry of readdirSync(from, { withFileTypes: true })) {
          if (entry.name === 'memory' || entry.name.startsWith('.')) continue;
          const src = join(from, entry.name);
          const dstDir = join(targetProjects, slug);
          const dst = join(dstDir, entry.name);
          if (existsSync(dst)) continue;
          if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            try { mkdirSync(dstDir, { recursive: true, mode: 0o700 }); } catch { continue; }
            if (mirrorFile(src, dst)) {
              created++;
              if (rememberSessionOrigin(origins, basename(entry.name, '.jsonl'), source.label)) originsChanged = true;
            }
          } else if (entry.isDirectory() && SESSION_ID_RE.test(entry.name)) {
            created += mirrorTree(src, dst);
          }
        }
      } catch { /* unreadable project dir */ }
    }
  }
  if (originsChanged) { try { writeJsonAtomic(sessionOriginsFile, origins); } catch { /* non-critical */ } }
  return created;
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
  const origins = readSessionOrigins();
  const sessions = [];
  const seen = new Set();
  for (const base of configRoots()) {
    const dir = join(base.dir, 'projects', hash);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
      const path = join(dir, file);
      let st;
      try { st = statSync(path); } catch { continue; }
      // Session links mirror the same inode into every account; list it once.
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sessionId = basename(file, '.jsonl');
      const origin = origins[sessionId];
      // Prefer the owning config dir's path over whichever account's mirrored
      // link happened to be scanned first.
      const originDir = origin === 'official' ? join(homedir(), '.claude-official')
        : origin && origin !== 'default' ? profile(origin) : null;
      const preferredPath = originDir ? join(originDir, 'projects', hash, file) : null;
      const shownPath = preferredPath && existsSync(preferredPath) ? preferredPath : path;
      sessions.push({
        account: origin || base.name || base.label,
        accountLabel: origin ? (origin === 'official' ? 'official' : accountAlias(origin)) : base.label,
        session_id: sessionId,
        path: shownPath,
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
  const seen = new Set();
  for (const base of configRoots()) {
    const projects = join(base.dir, 'projects');
    if (!existsSync(projects)) continue;
    for (const project of readdirSync(projects)) {
      const path = join(projects, project, `${id}.jsonl`);
      let st;
      try { st = statSync(path); } catch { continue; }
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ account: base.label, path });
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
  try {
    const origins = readSessionOrigins();
    if (rememberSessionOrigin(origins, event.session_id, account)) writeJsonAtomic(sessionOriginsFile, origins);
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
        : Array.isArray(content)
          ? content.filter(part => part?.type === 'text' || typeof part?.text === 'string').map(part => part?.text || '').join(' ')
          : '';
      const trimmed = String(text).trim();
      // Tool results are recorded as `type: 'user'` with no text blocks; keep
      // scanning backward for the actual last human message.
      if (!trimmed) continue;
      return trimmed;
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
  if (command.includes('claude-roster') || command.includes('claude-pool') || command.includes('claude-official.sh')) return false;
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
  if (status?.loggedIn !== true) return false;
  const plans = [status?.planTier, status?.subscriptionType].filter(Boolean).map(value => String(value).toLowerCase());
  // Pro/Max/Ultra (including 5x/20x), Team, Enterprise, and org gateways are
  // usable. Only an explicitly free / plan-less account is treated as unpaid.
  if (!plans.length) return true;
  const free = plan => plan === 'free' || plan === 'none' || /(^|[_-])free($|[_-])/.test(plan);
  return !plans.every(free);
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
      if (text.includes('[[claude-pool]]') || text.includes('[[claude-roster]]')) {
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
  const parsed = readJsonStrict(file);
  if (!parsed.ok) fail(t(`Cannot parse ${file}; fix its JSON first`, `无法解析 ${file}，请先修复 JSON`));
  const data = parsed.data || {};
  if (typeof data !== 'object' || Array.isArray(data)) fail(t(`Cannot use ${file}; expected a JSON object`, `${file} 不是 JSON 对象`));
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  if (!Array.isArray(data.hooks.UserPromptSubmit)) data.hooks.UserPromptSubmit = [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 45)],
  });
  writeJsonAtomic(file, data);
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
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      fail(t(`Cannot use ${file}; expected a JSON object`, `${file} 不是 JSON 对象`));
    }
  }
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  const rt = runtimePaths();
  const hookCommand = [scriptCommand(rt.hook, [], 10)];
  const isRosterHook = h => {
    const script = hookScript(h);
    return script === rt.hook || script === hook || legacyHookPattern.test(script || '');
  };

  // Remove the old bash hook so the same event is not written twice.
  for (const event of ['StopFailure', 'Stop', 'SessionStart', 'Notification']) {
    if (!Array.isArray(data.hooks[event])) continue;
    data.hooks[event] = data.hooks[event].filter(rule =>
      !rule.hooks?.some(h => legacyHooks.has(hookScript(h)) || legacyHooks.has(h.command)));
  }

  const stopFailureMatcher = 'rate_limit|billing_error|authentication_failed|oauth_org_not_allowed|account_on_hold|cloud_credential_error';
  const hookEvents = ['StopFailure', 'Stop', 'SessionStart', 'Notification'];
  for (const event of hookEvents) if (!Array.isArray(data.hooks[event])) data.hooks[event] = [];
  // Drop every roster rule (including ones still pointing at the source/npx
  // path) and re-add canonical runtime-path rules. This migrates old installs
  // and applies the timeout/matcher changes instead of leaving them stale.
  for (const event of hookEvents) {
    data.hooks[event] = data.hooks[event].filter(rule => !rule.hooks?.some(isRosterHook));
  }
  data.hooks.StopFailure.push({ matcher: stopFailureMatcher, hooks: hookCommand });
  data.hooks.Stop.push({ hooks: hookCommand });
  data.hooks.SessionStart.push({ hooks: hookCommand });
  // Claude Code emits rate/usage limits through several notification types and
  // message texts; a narrow matcher would silently miss them. Record all
  // notifications (the supervisor filters the payload).
  data.hooks.Notification.push({ hooks: hookCommand });

  // In-session /roster commands: the main entry's hidden mode blocks the
  // prompt and answers locally. One file, no extra session binary to ship.
  data.hooks.UserPromptSubmit ??= [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 45)],
  });

  const quote = value => `"${String(value).replace(/"/g, '\\"')}"`;
  const desiredStatusLine = isWin
    ? `${quote(process.execPath)} ${quote(rt.statusline)}`
    : quote(rt.statusline);
  // Older builds kept the replaced statusline under this private key; it is
  // never read and must not keep stale paths around.
  delete data._claudePool;
  delete data._claudeRoster;
  data.statusLine = { type: 'command', command: desiredStatusLine, refreshInterval: 5 };
  writeJsonAtomic(file, data);
  installSessionCommands(name);
}

function removeSessionHook(dir) {
  const file = join(dir, 'settings.json');
  const data = readJson(file, null);
  if (Array.isArray(data?.hooks?.UserPromptSubmit)) {
    data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
      !rule.hooks?.some(isSessionHookSpec));
    if (!data.hooks.UserPromptSubmit.length) delete data.hooks.UserPromptSubmit;
    if (!Object.keys(data.hooks).length) delete data.hooks;
    writeJsonAtomic(file, data);
  }
  const commandsDir = join(dir, 'commands');
  if (existsSync(commandsDir)) {
    for (const file of readdirSync(commandsDir)) {
      if (!/^(?:claude-)?roster(\.md|-.+\.md)$/.test(file)) continue;
      const path = join(commandsDir, file);
      try {
        if (readFileSync(path, 'utf8').includes('[[claude-pool]]') ||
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
    return script === rt.hook || legacyHookPattern.test(script || '');
  };
  const events = ['StopFailure', 'Stop', 'SessionStart', 'Notification'];
  const missing = events.filter(event =>
    !(Array.isArray(data.hooks?.[event]) && data.hooks[event].some(rule => rule.hooks?.some(isRosterHook))));
  const statuslineOk = String(data.statusLine?.command || '').includes(basename(rt.statusline));
  if (!statuslineOk) missing.push('statusLine');
  const sessionOk = Array.isArray(data.hooks?.UserPromptSubmit) && data.hooks.UserPromptSubmit.some(rule =>
    rule.hooks?.some(isSessionHookSpec));
  if (!sessionOk) missing.push('UserPromptSubmit');
  return { ok: missing.length === 0, missing };
}

// Copy onboarding / project trust / bypass acceptance from accounts that have
// already gone through the prompts, so an account switch does not stall on
// "trust this folder" or the bypass warning. Never copies auth fields.
function prepareAccount(name, cwd, sourceName, allNames, forceCwdTrust = false) {
  try {
    withProfileLockSync(name, () => {
      const targetConfigPath = join(profile(name), '.claude.json');
      const targetSettingsPath = join(profile(name), 'settings.json');
      const configResult = readJsonStrict(targetConfigPath);
      const settingsResult = readJsonStrict(targetSettingsPath);
      // A malformed config belongs to the user's account. Skip the copy rather
      // than replacing their file with an incomplete merge.
      const target = configResult.ok && configResult.data && typeof configResult.data === 'object' && !Array.isArray(configResult.data)
        ? configResult.data
        : (configResult.ok ? {} : null);
      const beforeConfig = target ? JSON.stringify(target) : null;
      const sources = [];
      const addSource = dir => { if (dir && !sources.includes(dir)) sources.push(dir); };
      // Only carry state from the account we are switching away from (plus the
      // user's global config). Copying every account's trusted paths/bypass flag
      // into every other account would erase the isolation this tool promises.
      if (sourceName && sourceName !== name) addSource(profile(sourceName));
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
        if (config && target) {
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

      if (target) {
        target.projects ??= {};
        for (const projectPath of trustedPaths) {
          target.projects[projectPath] = { ...(target.projects[projectPath] || {}), hasTrustDialogAccepted: true };
        }
        // Only write if something actually changed, avoiding unnecessary races
        // with live Claude Code processes updating `.claude.json`.
        if (!configResult.data || JSON.stringify(target) !== beforeConfig) {
          writeJsonAtomic(targetConfigPath, target);
        }
      }

      const targetSettings = settingsResult.ok ? (settingsResult.data || {}) : null;
      if (targetSettings) {
        const copyBypass = process.env.CLAUDE_ROSTER_COPY_BYPASS !== '0';
        let changed = false;
        if (targetSettings.theme === undefined && theme) { targetSettings.theme = theme; changed = true; }
        if (copyBypass && skipDangerous && targetSettings.skipDangerousModePermissionPrompt !== true) {
          targetSettings.skipDangerousModePermissionPrompt = true;
          changed = true;
        }
        if (changed) writeJsonAtomic(targetSettingsPath, targetSettings);
      }
    });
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
  if (loginArgs.includes('--help') || loginArgs.includes('-h')) {
    console.log(t(`Usage: ${prog} login [--browser] [name]

  no name   add an account automatically (named after the email prefix)
  name      re-authenticate an existing account

Official OAuth; the URL is printed and the browser is not opened unless --browser is given.`, `用法：${prog} login [--browser] [账号名]

  不带名字   自动添加账号（用邮箱前缀命名）
  账号名     重新登录已有账号

官方 OAuth；默认只打印 URL，不主动打开浏览器（加 --browser 才会打开）。`));
    process.exit(0);
  }
  const unknownFlags = loginArgs.filter(arg => arg.startsWith('-') && arg !== '--browser');
  if (unknownFlags.length) fail(t(`Unknown option: ${unknownFlags[0]}`, `未知参数: ${unknownFlags[0]}`));
  const positionals = loginArgs.filter(arg => !arg.startsWith('-'));
  if (positionals.length > 1) fail(t(`Usage: ${prog} login [--browser] [name]`, `用法：${prog} login [--browser] [账号名]`));
  const openBrowser = loginArgs.includes('--browser');
  const requested = positionals[0] || null;
  // No name: add a new account. Its name is derived from the email prefix
  // after OAuth completes, so there is no separate slot-naming step.
  const existing = requested ? resolveAccount(requested, configuredAccounts()) : null;
  if (requested && !existing) {
    fail(t(`Unknown account: ${requested}. Run ${prog} login without a name to add one.`, `未知账号: ${requested}。运行 ${prog} login（不带名字）添加新账号。`));
  }
  if (!existing && await recoverPendingLogin()) {
    console.log(t('Recovered the previous unfinished login; no new sign-in was started.', '已恢复上一次未完成的登录；未重新发起 OAuth。'));
    process.exit(process.exitCode ?? 0);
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
  const proxy = usageProxy(existing);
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
    if (code === 0 && existing) {
      clearAuthError(existing);
      const oauth = credentialsFor(existing);
      if (oauth?.accessToken) {
        saveOAuth(existing, oauth);
      } else {
        console.error(t(`Signed in, but could not read the credential for ${existing}; re-run ${prog} login ${existing}.`,
          `登录成功，但未能读取 ${existing} 的凭证；请重新运行 ${prog} login ${existing}。`));
        process.exitCode = 1;
      }
      const status = await readAuthStatus(existing);
      if (status) await rememberAccount(existing, status);
      await refreshUsage(existing, 0).catch(() => {});
    }
    if (!existing) {
      if (code === 0) {
        const saved = await finalizeNewAccount(pendingName);
        if (!saved) { process.exit(1); return; }
      } else {
        rmSync(profile(pendingName), { recursive: true, force: true });
        forgetKeychain(pendingName);
      }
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
    process.exit(process.exitCode ?? (code ?? (signal ? 1 : 0)));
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
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const cached = args.includes('--cached');
  if (!cached) ensureLauncher();
  const names = cmd === 'accounts' ? configuredAccounts() : accounts();
  if (!names.length) {
    if (json) console.log(JSON.stringify({ accounts: [] }, null, 2));
    else console.log(t(`No accounts yet. Run ${prog} login — the account is named after your email prefix.`, `还没有账号。运行 ${prog} login —— 账号会自动用邮箱前缀命名。`));
  } else {
  const state = readState();
  if (!cached) await refreshStaleUsage(names, 30 * 60 * 1000).catch(() => {});
  const results = cached
    ? names.map(name => ({ name, status: null }))
    : await Promise.all(names.map(async name => ({ name, status: await inspectAccount(name) })));
  const info = readAccountsInfo();
  const prefixCounts = new Map();
  for (const name of names) {
    const prefix = String(info[name]?.prefix || '').toLowerCase();
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1);
  }
  const rows = results.map(({ name, status }) => {
    const meta = info[name] || {};
    const { usage: usageData, stale, authError: authProblem } = statusUsage(name);
    const usage = usageData || {};
    const plan = planLabel(meta.plan || status?.planTier || status?.subscriptionType) || '-';
    const prefix = String(meta.prefix || '').toLowerCase();
    const isLegacySlot = /^pro\d+$/i.test(name);
    const baseName = !isLegacySlot
      ? name
      : (prefix && (prefixCounts.get(prefix) || 0) > 1 ? name : (meta.prefix || meta.email || name));
    const until = Number(state.accounts?.[name]?.cooldown_until || 0);
    const active = leaseAlive(state.accounts?.[name]?.lease);
    const onHold = !!authProblem && /account_on_hold/i.test(String(authProblem.error || ''));
    const statusKind = authProblem ? (onHold ? 'on_hold' : 'relogin')
      : until > Date.now() ? 'cooldown'
      : active ? 'active' : 'standby';
    return {
      name,
      display: baseName,
      email: status?.email || meta.email || null,
      plan,
      five_hour: isFiniteNum(usage.five_hour) ? usage.five_hour : null,
      five_hour_reset_at: validEpoch(usage.five_hour_reset_at),
      seven_day: isFiniteNum(usage.seven_day) ? usage.seven_day : null,
      seven_day_reset_at: validEpoch(usage.seven_day_reset_at),
      stale,
      usage_age: stale ? usageAge(usage) : null,
      auth_error: authProblem?.error || null,
      cooldown_until: until > Date.now() ? until : null,
      active,
      status: statusKind,
    };
  });
  if (json) {
    console.log(JSON.stringify({ accounts: rows }, null, 2));
  } else {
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
    rows.forEach((row, index) => {
      const baseLabel = String(row.display).slice(0, 19);
      const label = baseLabel + (row.auth_error ? '!' : row.stale ? '*' : '');
      if (row.stale) staleRows.push(`${baseLabel} ${row.usage_age}`);
      if (row.auth_error) authRows.push(baseLabel);
      const statePlain = row.status === 'on_hold' ? 'on hold'
        : row.status === 'relogin' ? 're-login'
        : row.cooldown_until ? `cooldown ${isoTime(row.cooldown_until)}`
        : row.active ? 'active' : 'standby';
      const stateLabel = (row.auth_error || row.cooldown_until) ? paint('31', statePlain)
        : row.active ? paint('32', statePlain) : paint('90', statePlain);
      const reset5 = fmtReset(row.five_hour_reset_at);
      const reset7 = fmtReset(row.seven_day_reset_at);
      console.log(
        `${String(index + 1).padEnd(2)} ${label.padEnd(20)} ${String(row.plan).padEnd(10)} ` +
        `${pad(fmtUsage(row.five_hour), plainUsage(row.five_hour), 13)} ` +
        `${pad(paint('90', reset5), reset5, 8)} ` +
        `${pad(fmtUsage(row.seven_day), plainUsage(row.seven_day), 13)} ` +
        `${pad(paint('90', reset7), reset7, 8)} ${stateLabel}`
      );
    });
    if (staleRows.length) console.log(t(`\n* usage cache older than 24h: ${staleRows.join(', ')}`, `\n* 用量缓存超过 24 小时：${staleRows.join('，')}`));
    if (authRows.length) console.log(t(`\n! sign-in expired: ${authRows.join(', ')}; run claude-roster login <account>`, `\n! 登录已失效：${authRows.join('，')}；运行 claude-roster login <账号>`));
    const cooled = rows.filter(row => row.cooldown_until).length;
    if (cooled) console.log(t(`\n${cooled}/${rows.length} accounts cooling down`, `\n${cooled}/${rows.length} 个账号在冷却中`));
  }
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
  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || 100);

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
  const currentName = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(process.env.CLAUDE_CONFIG_DIR || '')?.[1]) ||
    process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '';
  const names = inUse
    ? allNames.filter(name => leaseAlive(state.accounts?.[name]?.lease) || name === currentName)
    : allNames;
  const results = [];
  for (let i = 0; i < names.length; i++) {
    if (i > 0) await new Promise(resolve => setTimeout(resolve, 1500));
    const name = names[i];
    const ok = await refreshUsage(name, maxAgeMs);
    const usage = readUsage(name);
    // A machine-readable report should say which account failed and why instead
    // of only returning ok:false (e.g. pro4: account_on_hold from the token endpoint).
    const problem = ok ? null : (authError(name)?.error || t('refresh failed', '刷新失败'));
    results.push(problem ? { name, ok, usage, error: problem } : { name, ok, usage });
  }
  if (printAccounts) {
    for (const item of results) console.log(item.name);
  } else if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (!quiet) {
    for (const item of results) {
      const detail = item.error ? ` (${item.error})` : '';
      console.log(`${item.name} → ${usageDisplay(item.usage) || (item.ok ? t('no usage', '无用量') : t('refresh failed', '刷新失败'))}${detail}`);
    }
  }
  // With --json the report itself succeeded even when one account could not be
  // refreshed; callers read per-row ok/error. Only the human output signals failure.
  process.exitCode = json ? 0 : (results.some(item => !item.ok && !item.usage) ? 1 : 0);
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
  // config. Deduplicate by session filename, keeping the newest copy. Session
  // links are hard links mirrored into every account, so attribute a file to
  // the account that created it (origins index) rather than to whichever
  // account's directory happens to be scanned first.
  const origins = readSessionOrigins();
  const unique = new Map();
  for (const scope of chosen) {
    for (const file of listJsonlFiles(join(scope.dir, 'projects'), cutoff)) {
      const key = basename(file.path);
      const sessionId = basename(file.path, '.jsonl');
      const origin = origins[sessionId];
      if (only && origin && origin !== only) continue;
      const previous = unique.get(key);
      if (!previous || file.mtime > previous.mtime) unique.set(key, { ...file, scope: origin || scope.name });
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
} else if (cmd === 'sync') {
  // Refresh the hard-link view used by the native /resume picker. Runs
  // automatically before every launch; exposed for already-open sessions.
  const args = process.argv.slice(3);
  const accountFlag = args.indexOf('--account');
  const requested = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const names = accounts();
  const targets = requested ? [resolveAccount(requested, names)] : names;
  if (requested && !targets[0]) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  if (!targets.length) fail(t('No accounts yet.', '还没有账号。'));
  for (const name of targets) {
    const added = linkSessionsInto(name);
    console.log(t(`${accountAlias(name)}: ${added} session link${added === 1 ? '' : 's'} added`,
      `${accountAlias(name)}: 新增 ${added} 个会话链接`));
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
  const scopeCwd = all ? null : resolve(process.cwd());
  const rosterDirs = new Set(configuredAccounts().map(name => resolve(profile(name))));
  const result = [];
  for (const pane of panes) {
    const paneCwd = resolve(pane.cwd || process.cwd());
    if (scopeCwd && paneCwd !== scopeCwd && !paneCwd.startsWith(scopeCwd + sep)) continue;
    const rows = [];
    for (const pid of pane.claudePids) {
      const configDir = claudeConfigDir(pid) || join(homedir(), '.claude-official');
      if (!all && !rosterDirs.has(resolve(configDir))) continue;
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
    if (!result.length) {
      console.log(all
        ? t('No tmux pane is running Claude.', '没有找到正在运行 Claude 的 tmux pane。')
        : t(`No roster pane in this project. Use ${prog} panes --all to scan all tmux panes.`, `当前项目没有 roster 的 tmux pane。用 ${prog} panes --all 扫描全部。`));
    }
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
        console.log(`    ${prog} --resume ${newest.path}\n`);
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
} else if (cmd === 'proxy') {
  const args = process.argv.slice(3);
  const sub = (args[0] || '').toLowerCase();
  const json = args.includes('--json');
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(t(`Usage:
  ${prog} proxy [--json]               show default and per-account proxies
  ${prog} proxy set <url>              set default proxy for all accounts
  ${prog} proxy set <account> <url>    set a dedicated proxy for one account
  ${prog} proxy clear [account]        clear default or per-account proxy

Supported schemes: http://, https://, socks5://, socks5h://`, `用法：
  ${prog} proxy [--json]               查看默认代理和每账号独立代理
  ${prog} proxy set <url>              设置全局默认代理
  ${prog} proxy set <账号> <url>       为指定账号绑定独立出口代理
  ${prog} proxy clear [账号]           清除默认代理或指定账号代理

支持协议：http://、https://、socks5://、socks5h://`));
  } else if (sub === 'set') {
    const rest = args.slice(1).filter(a => !a.startsWith('-'));
    if (rest.length === 1) {
      const url = rest[0].trim();
      if (!validProxyUrl(url)) fail(t(`Invalid proxy URL: ${url}`, `无效的代理地址: ${url}`));
      const cfg = readConfig();
      cfg.proxy = url;
      writeConfig(cfg);
      console.log(t(`Default proxy set to ${url}`, `默认代理已设为 ${url}`));
    } else if (rest.length === 2) {
      const [requested, rawUrl] = rest;
      const url = rawUrl.trim();
      const resolved = resolveAccount(requested, configuredAccounts());
      if (!resolved) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
      if (!validProxyUrl(url)) fail(t(`Invalid proxy URL: ${url}`, `无效的代理地址: ${url}`));
      const cfg = readConfig();
      cfg.accountProxies[resolved] = url;
      writeConfig(cfg);
      console.log(t(`Proxy for ${accountAlias(resolved)} set to ${url}`, `${accountAlias(resolved)} 的独立代理已设为 ${url}`));
    } else {
      fail(t(`Usage: ${prog} proxy set [account] <url>`, `用法: ${prog} proxy set [账号] <url>`));
    }
  } else if (sub === 'clear' || sub === 'unset' || sub === 'rm') {
    const target = args.slice(1).find(a => !a.startsWith('-'));
    const cfg = readConfig();
    if (target) {
      const resolved = resolveAccount(target, configuredAccounts());
      if (!resolved) fail(t(`Unknown account: ${target}`, `未知账号: ${target}`));
      delete cfg.accountProxies[resolved];
      writeConfig(cfg);
      console.log(t(`Cleared dedicated proxy for ${accountAlias(resolved)}`, `已清除 ${accountAlias(resolved)} 的独立代理`));
    } else {
      cfg.proxy = null;
      writeConfig(cfg);
      console.log(t('Cleared default proxy', '已清除默认代理'));
    }
  } else if (!sub || sub === '--json' || sub === 'show') {
    const cfg = readConfig();
    const names = configuredAccounts();
    const def = proxyForAccount(null);
    const rows = names.map(name => {
      const eff = proxyForAccount(name);
      return { name, alias: accountAlias(name), proxy: eff.url, source: eff.source, dedicated: !!cfg.accountProxies[name] };
    });
    if (json) {
      console.log(JSON.stringify({ default: def, config: cfg, accounts: rows }, null, 2));
    } else {
      console.log(t(`default: ${def.url ? `${def.url} (${def.source})` : '(none)'}`,
        `默认代理: ${def.url ? `${def.url}（${def.source}）` : '（未配置）'}`));
      for (const row of rows) {
        const tag = row.dedicated ? t(' [dedicated]', ' [独立代理]') : '';
        console.log(`  ${row.alias} → ${row.proxy || t('(direct)', '（直连）')}${tag}`);
      }
    }
  } else {
    fail(t(`Unknown proxy action: ${sub}. Run ${prog} proxy --help.`, `未知 proxy 子命令: ${sub}。运行 ${prog} proxy --help 查看用法。`));
  }
} else if (cmd === 'remove' || cmd === 'rm') {
  const target = process.argv.slice(3).find(arg => !arg.startsWith('-'));
  if (!target) fail(t(`Usage: ${prog} remove <account>`, `用法: ${prog} remove <账号>`));
  const names = configuredAccounts();
  const resolved = resolveAccount(target, names);
  if (!resolved) fail(t(`Unknown account: ${target}`, `未知账号: ${target}`));
  const label = accountAlias(resolved);
  const nextNames = names.filter(n => n !== resolved);
  writeJsonAtomic(accountsFile, nextNames);
  await withStateLock(() => {
    const state = readState();
    if (state.accounts?.[resolved]) {
      delete state.accounts[resolved];
      writeState(state);
    }
    const info = readAccountsInfo();
    if (info[resolved]) {
      delete info[resolved];
      writeJsonAtomic(accountsInfoFile, info);
    }
  }).catch(() => {});
  const cfg = readConfig();
  if (cfg.accountProxies[resolved]) {
    delete cfg.accountProxies[resolved];
    writeConfig(cfg);
  }
  forgetKeychain(resolved);
  for (const file of [
    usageFile(resolved),
    authErrorFile(resolved),
    join(lastSessionDir, `${resolved}.json`),
    join(usageDir, `${resolved}.refresh.lock`),
    join(root, `.profile-${resolved}.lock`),
  ]) {
    try { rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  try { rmSync(profile(resolved), { recursive: true, force: true }); } catch { /* ignore */ }
  logEvent({ event: 'account_removed', account: resolved });
  console.log(t(`Removed account ${label} (${resolved})`, `已移除账号 ${label}（${resolved}）`));
} else if (cmd === 'rename') {
  const args = process.argv.slice(3).filter(arg => !arg.startsWith('-'));
  const [from, to] = args;
  if (!from || !to) fail(t(`Usage: ${prog} rename <account> <new-name>`, `用法: ${prog} rename <账号> <新名称>`));
  const names = configuredAccounts();
  const resolved = resolveAccount(from, names);
  if (!resolved) fail(t(`Unknown account: ${from}`, `未知账号: ${from}`));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(to)) {
    fail(t(`Invalid account name: ${to} (letters, digits, dot, dash, underscore)`,
      `账号名不合法: ${to}（只能用字母、数字、点、横线、下划线）`));
  }
  if (to === resolved) fail(t('Old and new names are the same', '新旧账号名相同'));
  if (names.includes(to) || existsSync(profile(to))) fail(t(`Account already exists: ${to}`, `账号已存在: ${to}`));
  if (!existsSync(profile(resolved))) fail(t(`Missing profile directory for ${resolved}`, `账号目录不存在: ${resolved}`));

  // Capture credentials and sibling Keychain secrets before the config dir
  // moves: the Keychain service name is derived from the dir hash, so the new
  // name needs its own item. Never leak Keychain-only secrets to plaintext
  // `.credentials.json` on macOS, and only remove the old Keychain item after
  // the new one is safely written.
  const oauth = credentialsFor(resolved);
  const oldStores = readCredentialStores(resolved);
  renameSync(profile(resolved), profile(to));
  if (oauth) {
    const saved = saveOAuth(to, oauth, oldStores);
    if (saved) forgetKeychain(resolved);
    else note(t(`Renamed ${resolved} → ${to}, but could not update Keychain; keeping old Keychain entry`, `已重命名 ${resolved} → ${to}，但未能写入新 Keychain，已保留旧条目`));
  }
  writeJsonAtomic(accountsFile, names.map(n => n === resolved ? to : n));
  await withStateLock(() => {
    const state = readState();
    if (state.accounts?.[resolved]) {
      state.accounts[to] = state.accounts[resolved];
      delete state.accounts[resolved];
      writeState(state);
    }
    const info = readAccountsInfo();
    if (info[resolved]) {
      info[to] = info[resolved];
      delete info[resolved];
      writeJsonAtomic(accountsInfoFile, info);
    }
  }).catch(() => {});
  const cfg = readConfig();
  if (cfg.accountProxies?.[resolved]) {
    cfg.accountProxies[to] = cfg.accountProxies[resolved];
    delete cfg.accountProxies[resolved];
    writeConfig(cfg);
  }
  for (const [src, dst] of [
    [usageFile(resolved), usageFile(to)],
    [authErrorFile(resolved), authErrorFile(to)],
    [join(lastSessionDir, `${resolved}.json`), join(lastSessionDir, `${to}.json`)],
  ]) {
    try { if (existsSync(src)) renameSync(src, dst); } catch { /* best effort */ }
  }
  const rewriteAccountPath = value => (typeof value === 'string'
    ? value.replace(`${sep}accounts${sep}${resolved}${sep}`, `${sep}accounts${sep}${to}${sep}`)
    : value);
  try {
    const usage = readJson(usageFile(to), null);
    if (usage && typeof usage.transcript_path === 'string') {
      const nextPath = rewriteAccountPath(usage.transcript_path);
      if (nextPath !== usage.transcript_path) {
        usage.transcript_path = nextPath;
        writeJsonAtomic(usageFile(to), usage);
      }
    }
  } catch { /* best effort */ }
  for (const stale of [
    join(usageDir, `${resolved}.refresh.lock`),
    join(root, `.profile-${resolved}.lock`),
  ]) {
    try { rmSync(stale, { force: true }); } catch { /* ignore */ }
  }
  try {
    const origins = readSessionOrigins();
    let changed = false;
    for (const [id, account] of Object.entries(origins)) {
      if (account === resolved) { origins[id] = to; changed = true; }
    }
    if (changed) writeJsonAtomic(sessionOriginsFile, origins);
  } catch { /* best effort */ }
  for (const pointer of [join(root, 'last-session.json'), join(lastSessionDir, `${to}.json`)]) {
    try {
      const last = readJson(pointer, null);
      if (last && (last.account === resolved || pointer.endsWith(`${sep}${to}.json`))) {
        let changed = false;
        if (last.account === resolved) { last.account = to; changed = true; }
        const nextPath = rewriteAccountPath(last.transcript_path);
        if (nextPath !== last.transcript_path) { last.transcript_path = nextPath; changed = true; }
        if (changed) writeJsonAtomic(pointer, last);
      }
    } catch { /* best effort */ }
  }
  logEvent({ event: 'account_renamed', from: resolved, account: to });
  console.log(t(`Renamed account ${resolved} → ${to}`, `已重命名账号 ${resolved} → ${to}`));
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
    for (const name of names) linkSessionsInto(name);
    console.log(t('Auto-repair: hooks / statusline / trust / onboarding / session links', '自动修复: hooks / statusline / trust / onboarding / 会话链接'));
  } else if (fix) {
    console.log(t(`Auto-repair skipped: no accounts yet; run ${prog} login`, `自动修复跳过: 还没有账号，先运行 ${prog} login`));
  }
  const proxyTargets = new Map();
  const addProxyTarget = (url, label) => {
    if (!url) return;
    if (!proxyTargets.has(url)) proxyTargets.set(url, []);
    proxyTargets.get(url).push(label);
  };
  const defProxy = proxyForAccount(null);
  if (defProxy.url && defProxy.source !== 'ambient') addProxyTarget(defProxy.url, 'default');
  for (const name of names) {
    const p = proxyForAccount(name);
    if (p.url && p.source === 'account') addProxyTarget(p.url, accountAlias(name));
  }
  if (proxyTargets.size) {
    for (const [proxy, labels] of proxyTargets) {
      const tag = labels.length === 1 && labels[0] === 'default' ? '' : ` [${labels.join(', ')}]`;
      try {
        const code = curlExec(['-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_code}', '--proxy', proxy, 'https://api.anthropic.com/v1/models'], { encoding: 'utf8' }).trim();
        console.log(`proxy:    ${proxy}${tag} → api.anthropic.com ${code || 'no-code'}`);
        if (!['200', '401', '403'].includes(code)) issues.push(t(`Proxy ${proxy}${tag} cannot reach api.anthropic.com`, `代理 ${proxy}${tag} 到不了 api.anthropic.com`));
      } catch (error) {
        console.log(t(`proxy:    ${proxy}${tag} → check failed (${error.message})`, `proxy:    ${proxy}${tag} → 检查失败（${error.message}）`));
        issues.push(t(`Proxy ${proxy}${tag} check failed`, `代理 ${proxy}${tag} 检查失败`));
      }
    }
  } else {
    console.log(hasWrapper
      ? t('proxy:    (not set; the wrapper configures it)', 'proxy:    (未配置，依赖 wrapper 内部设置)')
      : t(`proxy:    (not set; run ${prog} proxy set <url> or set HTTPS_PROXY)`, `proxy:    (未配置；可运行 ${prog} proxy set <url> 或设置 HTTPS_PROXY)`));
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
    if (status?.loggedIn && !credentialsFor(name)?.accessToken) {
      console.log(t('  credentials: unreadable; run login <account> to refresh them',
        '  credentials: 无法读取；请运行 login <账号> 重新登录'));
      issues.push(t(`${accountAlias(name)} credential not readable (re-login required)`, `${accountAlias(name)} 凭证不可读（需要重新登录）`));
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
  // Flags that shape how Claude Code runs, and can therefore be replayed when
  // the next account picks up the same transcript. Session selectors and the
  // positional prompt are deliberately excluded.
  const replayValueFlags = new Set([
    '--permission-mode', '--model', '--fallback-model', '--settings', '--effort',
    '--agent', '--setting-sources', '--permission-prompt-tool', '--agents', '--plugin-dir',
    '--append-system-prompt', '--append-system-prompt-file', '--system-prompt',
    '--system-prompt-file', '--max-turns', '--max-budget-usd',
  ]);
  // These take one or more values (e.g. --add-dir a b).
  const replayVariadicFlags = new Set([
    '--add-dir', '--mcp-config', '--allowedTools', '--allowed-tools',
    '--disallowedTools', '--disallowed-tools',
  ]);
  const replayBooleanFlags = new Set([
    '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions',
    '--strict-mcp-config', '--restricted', '--safe-mode', '--verbose',
  ]);
  const replayFlagValue = (input, index, flag) => {
    if (flag.includes('=')) return { value: flag, next: index };
    if (input[index + 1] === undefined) return null;
    return { value: [flag, input[index + 1]], next: index + 1 };
  };
  const replayableArgs = input => {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      const arg = input[i];
      if (arg === '--') break;
      if (!arg.startsWith('-')) continue;
      const flag = arg.split('=')[0];
      if (flag === '--resume' || flag === '-r') {
        if (i + 1 < input.length && !input[i + 1].startsWith('-')) i++;
        continue;
      }
      if (['--continue', '-c', '--fork-session', '--no-session-persistence', '--print', '-p'].includes(flag)) continue;
      if (replayBooleanFlags.has(flag)) { out.push(arg); continue; }
      if (replayVariadicFlags.has(flag)) {
        out.push(arg);
        if (flag === arg) {
          let j = i + 1;
          while (j < input.length && !input[j].startsWith('-')) { out.push(input[j]); j++; }
          i = j - 1;
        }
        continue;
      }
      if (replayValueFlags.has(flag)) {
        const picked = replayFlagValue(input, i, arg);
        if (!picked) continue;
        out.push(...(Array.isArray(picked.value) ? picked.value : [picked.value]));
        i = picked.next;
      }
    }
    return out;
  };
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

  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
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
  let childStartedAt = 0;
  let currentName = null;
  let currentSessionId = null;
  let pending = null;
  let highUsage = null;
  let accountInvalid = false;
  let closing = false;
  let aborting = false;
  let usageTimer = null;
  let leaseTimer = null;
  let killTimers = [];
  let consecutiveFailovers = 0;
  let quickExitRetries = 0;
  let interrupted = false;
  const rateLimitStreak = new Map();
  let ptyLogPath = null;
  let ptyOffset = 0;
  let ptyTail = '';
  let ptyLastActivityAt = 0;
  let ptySuspect = null;
  const ptyMode = String(process.env.CLAUDE_ROSTER_PTY || 'auto').toLowerCase();
  const ptyEnabled = ptyMode !== '0' && ptyMode !== 'off' && !isWin && hasScriptBin() &&
    (ptyMode === 'force' || (!!process.stdin.isTTY && !!process.stdout.isTTY));
  const ptyIdleConfirmMs = Math.max(300, Number(process.env.CLAUDE_ROSTER_PTY_IDLE_MS) || 2500);
  const firstArgs = claudeArgs.filter((x, i) => !(i === 0 && x === '--'));
  const replayArgs = replayableArgs(firstArgs);
  const cliResumePath = (() => {
    const idx = firstArgs.findIndex(arg => arg === '--resume' || arg === '-r');
    if (idx !== -1 && firstArgs[idx + 1] && !firstArgs[idx + 1].startsWith('-')) {
      const candidate = firstArgs[idx + 1];
      if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    const eq = firstArgs.find(arg => arg.startsWith('--resume='));
    if (eq) {
      const candidate = eq.slice('--resume='.length);
      if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    return null;
  })();
  let currentTranscriptPath = cliResumePath;

  function sameFileOrPath(a, b) {
    if (!a || !b) return false;
    if (resolve(a) === resolve(b)) return true;
    try {
      const sa = statSync(a);
      const sb = statSync(b);
      return sa.dev === sb.dev && sa.ino === sb.ino;
    } catch { return false; }
  }
  function eventTimestamp(file) {
    const modern = /^event-(\d{13,})-/.exec(file);
    if (modern) return Number(modern[1]);
    const legacy = /^event-\d+-(\d{13,})-/.exec(file);
    if (legacy) return Number(legacy[1]);
    return null;
  }
  function clearKillTimers() {
    for (const timer of killTimers) clearTimeout(timer);
    killTimers = [];
  }
  function signalTree(pid, signal, includeRoot = true) {
    if (!pid) return;
    if (!isWin) {
      try {
        const table = processTable();
        for (const descPid of descendants(table, pid).reverse()) {
          try { process.kill(descPid, signal); } catch { /* already gone */ }
        }
      } catch { /* best effort */ }
    }
    if (includeRoot) {
      try { process.kill(pid, signal); } catch { /* already gone */ }
    }
  }
  function scheduleKill(targetChild) {
    if (!targetChild) return;
    clearKillTimers();
    const termTimer = setTimeout(() => {
      if (child !== targetChild) return;
      // Signal inner claude process first so `script` sees PTY EOF and restores
      // the outer terminal's termios cleanly before exiting.
      signalTree(targetChild.pid, 'SIGTERM', !ptyLogPath);
      if (ptyLogPath) {
        const outerTimer = setTimeout(() => {
          if (child === targetChild) {
            try { targetChild.kill('SIGTERM'); } catch { /* already gone */ }
          }
        }, 400);
        killTimers.push(outerTimer);
      }
    }, 1500);
    const killTimer = setTimeout(() => {
      if (child === targetChild) {
        logEvent({ event: 'force_kill', account: currentName });
        signalTree(targetChild.pid, 'SIGKILL', true);
      }
    }, 6500);
    killTimers.push(termTimer, killTimer);
  }
  function setPending(next) {
    // Once a hard interruption (completed=false) is recorded, never let a
    // subsequent soft Stop (completed=true) overwrite it during the kill window.
    if (pending && !pending.completed && next.completed) return;
    if (pending && !pending.completed && !next.completed) return;
    pending = next;
  }
  function triggerPtyFailover(name, match, source, usage = null) {
    if (!child || closing || pending || aborting || name !== currentName) return;
    setPending({
      reason: '限额错误',
      completed: false,
      five_hour: usage?.five_hour,
      seven_day: usage?.seven_day,
      five_hour_reset_at: usage?.five_hour_reset_at,
      seven_day_reset_at: usage?.seven_day_reset_at,
      transcript_path: currentTranscriptPath || resume || undefined,
    });
    closing = true;
    scheduleKill(child);
    logEvent({ event: 'usage_limit', account: name, match, source, five_hour: usage?.five_hour, seven_day: usage?.seven_day });
  }
  function pollPtyOutput() {
    if (!ptyLogPath || !child || closing || pending || aborting) return;
    let st;
    try { st = statSync(ptyLogPath); } catch { return; }
    if (st.size > ptyOffset) {
      const toRead = Math.min(65_536, st.size - ptyOffset);
      const buf = Buffer.alloc(toRead);
      let fd = null;
      let n = 0;
      try {
        fd = openSync(ptyLogPath, 'r');
        n = readSync(fd, buf, 0, toRead, ptyOffset);
      } catch { n = 0; }
      finally { if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } } }
      if (n > 0) {
        ptyOffset += n;
        ptyLastActivityAt = Date.now();
        const chunk = stripAnsi(buf.subarray(0, n).toString('utf8'));
        ptyTail = (ptyTail + chunk).slice(-4096);
        if (!ptySuspect) {
          const match = detectPtyLimitDialog(ptyTail);
          if (match) {
            const observedName = currentName;
            const suspect = { match, seenAt: Date.now(), offsetAtDetect: ptyOffset, checking: true };
            ptySuspect = suspect;
            // Double-confirm: immediately check authoritative API usage so real
            // 100% limits switch in ~1s without false-triggering on code/prose.
            refreshUsage(observedName, 0, { timeoutMs: 4000 }).then(ok => {
              if (ptySuspect !== suspect) return;
              const usage = readUsage(observedName);
              if (ok && usageLimited(usage, 100, 100)) {
                triggerPtyFailover(observedName, match, 'pty+api', usage);
              } else {
                suspect.checking = false;
              }
            }).catch(() => {
              if (ptySuspect === suspect) suspect.checking = false;
            });
          }
        }
      }
    }
    if (ptySuspect && !ptySuspect.checking && !pending && !closing && child) {
      // If Claude kept streaming significant text after the phrase appeared, it
      // was discussion/code output rather than a blocking modal limit dialog.
      if (ptyOffset - ptySuspect.offsetAtDetect > 512) {
        ptySuspect = null;
      } else if (Date.now() - ptyLastActivityAt >= ptyIdleConfirmMs) {
        const usage = readUsage(currentName, { allowStale: true });
        triggerPtyFailover(currentName, ptySuspect.match, 'pty+idle', usage);
      }
    }
  }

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
    files.sort((a, b) => {
      if (a === 'event-usage.json' && b !== 'event-usage.json') return -1;
      if (b === 'event-usage.json' && a !== 'event-usage.json') return 1;
      const ta = eventTimestamp(a);
      const tb = eventTimestamp(b);
      if (ta !== null && tb !== null && ta !== tb) return ta - tb;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const file of files) {
      const path = join(runDir, file);
      let event;
      try { event = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      rmSync(path, { force: true });

      // Events from a different account (for example a background fork that
      // inherited this supervisor's event dir) must not be attributed to the
      // account currently in use.
      const sourceAccount = event._claude_roster_account || (event.kind === 'usage' ? event.account : '');
      if (sourceAccount && currentName && sourceAccount !== currentName) continue;

      // Same-account nested sessions (a fork, a background agent) inherit this
      // event directory. Bind to the supervised session id so they cannot pause
      // or resume the foreground conversation.
      const sourceSession = typeof event.session_id === 'string' ? event.session_id : '';
      const sourceTranscript = typeof event.transcript_path === 'string' ? event.transcript_path : '';
      if (sourceSession) {
        // A resumed process should keep its session id; if Claude Code changes
        // it (or opens the hard-linked path under the new account), matching
        // path or inode still identifies the supervised conversation.
        const trackedTranscript = resume || currentTranscriptPath;
        const sameTranscript = !!trackedTranscript && !!sourceTranscript &&
          sameFileOrPath(sourceTranscript, trackedTranscript);
        // `/clear`, `/compact`, and native `/resume` legitimately switch the
        // session id in the same live foreground process, so their SessionStart
        // is authoritative. A nested `claude` (source startup/fork) is not.
        const rebind = event.hook_event_name === 'SessionStart' &&
          /^(clear|compact|resume)$/i.test(String(event.source || ''));
        if (rebind) {
          currentSessionId = sourceSession;
          if (sourceTranscript && isAbsolute(sourceTranscript)) currentTranscriptPath = sourceTranscript;
        } else if (sameTranscript) currentSessionId = sourceSession;
        else if (!currentSessionId) currentSessionId = sourceSession;
        else if (sourceSession !== currentSessionId) continue;
      }
      if (sourceTranscript && isAbsolute(sourceTranscript) && existsSync(sourceTranscript)) {
        currentTranscriptPath = sourceTranscript;
      }

      if (event.kind === 'usage') {
        if (currentName) {
          const existing = readUsage(currentName, { allowStale: true }) || {};
          const merged = { ...existing };
          if (isFiniteNum(event.five_hour)) {
            merged.five_hour = event.five_hour;
            if (validEpoch(event.five_hour_reset_at) !== null) merged.five_hour_reset_at = event.five_hour_reset_at;
          }
          if (isFiniteNum(event.seven_day)) {
            merged.seven_day = event.seven_day;
            if (validEpoch(event.seven_day_reset_at) !== null) merged.seven_day_reset_at = event.seven_day_reset_at;
          }
          merged.statusline_updated_at = Date.now();
          merged.updated_at = Date.now();
          try { writeJsonAtomic(usageFile(currentName), merged); } catch { /* cache only */ }
        }
        const fiveUsed = isFiniteNum(event.five_hour) ? event.five_hour : -1;
        const weekUsed = isFiniteNum(event.seven_day) ? event.seven_day : -1;
        // At 100% Claude Code pauses the turn until the window resets and may
        // emit no Stop/StopFailure at all (it shows "continuing automatically
        // at ..."). Waiting for a turn boundary would leave the session stuck on
        // a dead account, so switch as soon as the exhausted window is reported.
        if ((fiveUsed >= 100 || weekUsed >= 100) && !pending && child && !closing) {
          setPending({ ...event, reason: '限额错误', completed: false });
          closing = true;
          scheduleKill(child);
          logEvent({ event: 'usage_limit', account: currentName, five_hour: event.five_hour, seven_day: event.seven_day });
        }
        if (fiveUsed >= threshold5 || weekUsed >= threshold7) highUsage = { ...event, _at: Date.now() };
        continue;
      }

      if (['SessionStart', 'Stop', 'StopFailure', 'Notification'].includes(event.hook_event_name)) {
        recordLastSession(currentName, event);
      }

      const notificationType = String(event.notification_type || '').toLowerCase();
      const nonLimitNotification = ['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'auth_success'].includes(notificationType);
      const notificationText = `${event.notification_type || ''} ${event.title || ''} ${event.message || ''}`;
      // Claude Code's pause dialog says "You've hit your 5-hour limit" /
      // "limit resets 2:20am". Match specific limit phrases only, and ignore
      // normal permission/idle prompts so unrelated text cannot false-trigger.
      const limitNotice = !nonLimitNotification && (notificationType === 'rate_limit' ||
        /rate.?limit|usage.?limit|limit reached|5.?hour limit|7.?day limit|weekly limit|hit your .*limit|limit resets|out of extra usage/i.test(notificationText));
      const switchErrors = ['rate_limit', 'billing_error', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'cloud_credential_error'];
      if (event.hook_event_name === 'Notification' && !event.agent_id && limitNotice) {
        setPending({ ...event, reason: '限额错误', completed: false });
      } else if (event.hook_event_name === 'StopFailure' && switchErrors.includes(event.error) && !event.agent_id) {
        setPending({
          ...event,
          reason: event.error === 'rate_limit' ? '限额错误' : '订阅或登录状态失效',
          completed: false,
        });
      } else if (event.hook_event_name === 'Stop' && !event.agent_id) {
        // A clean Stop means the turn finished normally; reset consecutive
        // failover counter and clear any unconfirmed PTY suspect.
        if (!pending) {
          consecutiveFailovers = 0;
          ptySuspect = null;
        }
        const noBgTasks = !Array.isArray(event.background_tasks) || event.background_tasks.length === 0;
        const noCrons = !Array.isArray(event.session_crons) || event.session_crons.length === 0;
        if (((highUsage && Date.now() - highUsage._at < 5 * 60_000) || accountInvalid) && noBgTasks && noCrons) {
          setPending({
            ...event,
            reason: accountInvalid ? '订阅已失效'
              : `用量接近上限 (5h ${highUsage?.five_hour ?? '-'}%, 7d ${highUsage?.seven_day ?? '-'}%)`,
            completed: true,
          });
        }
      }

      if (pending && child && !closing) {
        closing = true;
        scheduleKill(child);
      }
    }
    pollPtyOutput();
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
    clearKillTimers();
    stopLeaseTimer();
    releaseLeaseSync(currentName);
    try { rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }

  async function start() {
    if (aborting) return;
    pending = null;
    highUsage = null;
    const { available, skipped } = await rankAccountCandidates(names, { threshold5, threshold7, strategy, cooldown });
    if (aborting) return;
    if (!available.length) {
      const unpaid = skipped.filter(item => item.skip === 'not-paid');
      if (unpaid.length && unpaid.length === skipped.length) {
        fail(t(`No Pro/Max/Ultra account found (${unpaid.map(item => item.name).join(', ')}). Add one: ${prog} login`, `没有找到 Pro/Max/Ultra 账号（${unpaid.map(item => item.name).join('，')}）。请运行 ${prog} login 添加。`));
      }
      const now = Date.now();
      const next = skipped.length
        ? Math.min(...skipped.map(item => Number(item.until) || now + 30_000))
        : now + 30_000;
      const delay = Math.max(1000, Math.min(next - now, 15 * 60 * 1000));
      const resumeAt = new Date(next).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      note(t(`No usable account; re-checking in ${Math.ceil(delay / 1000)}s (earliest reset ${resumeAt})`,
        `暂无可用账号（最早 ${resumeAt} 恢复），后台等待 ${Math.ceil(delay / 1000)} 秒后自动复查`));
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
    const activeResume = resume || currentTranscriptPath;
    const resumeCwd = activeResume ? sessionCwd(activeResume) : null;
    if (resumeCwd && resumeCwd !== process.cwd()) prepareAccount(name, resumeCwd, previousName, names, true);
    const shared = !!choice.leased;
    await acquireLease(name);
    startLeaseTimer(name);
    if (shared) {
      logEvent({ event: 'pick_shared', account: name, strategy, usage: usageLabel(choice.usage) });
    }
    logEvent({ event: 'pick', account: name, strategy, usage: usageLabel(choice.usage), shared });

    // On failover, replay the flags that shape the run (permission mode, model,
    // settings, MCP, allowed tools, dirs). The positional prompt and session
    // selectors are not replayed.
    const autoContinue = process.env.CLAUDE_ROSTER_AUTO_CONTINUE !== '0';
    const lastUser = resume ? lastUserText(resume) : '';
    const alreadyNoted = /^Continue from the last completed step\./.test(lastUser) ||
      /\[claude-roster\]/.test(lastUser) && /(account limit|账号额度中断)/.test(lastUser);
    const tooManyFailovers = consecutiveFailovers >= Math.max(names.length, 3);
    if (tooManyFailovers && resume && !resumeCompleted && autoContinue) {
      logEvent({ event: 'auto_continue_paused', account: name, consecutiveFailovers });
      note(t('Multiple accounts failed consecutively; paused auto-continue so you can inspect the session.',
        '多个账号连续触发中断；已暂停自动续发，避免重复追加提示。'));
    }
    const hiddenNote = 'Continue the same task from the current state. Check what has already been done and do not repeat completed steps.';
    const continuePrompt = t('Continue', '继续');
    const addContinue = resume && !resumeCompleted && autoContinue && !alreadyNoted && !tooManyFailovers;
    let args = resume ? ['--resume', resume, ...replayArgs] : firstArgs;
    if (addContinue) {
      // Keep the visible conversation to one short prompt; the detailed
      // instruction goes into the system prompt, invisible in the transcript.
      const flagIndex = args.indexOf('--append-system-prompt');
      const eqIndex = args.findIndex(arg => arg.startsWith('--append-system-prompt='));
      if (flagIndex !== -1 && args[flagIndex + 1] !== undefined) {
        args[flagIndex + 1] += `\n\n${hiddenNote}`;
        args.push('--', continuePrompt);
      } else if (eqIndex !== -1) {
        args[eqIndex] += `\n\n${hiddenNote}`;
        args.push('--', continuePrompt);
      } else {
        // Putting --append-system-prompt right before the positional prompt
        // also terminates any preceding variadic flag (--allowedTools, --add-dir).
        args = [...args, '--append-system-prompt', hiddenNote, continuePrompt];
      }
    }
    const meta = readAccountsInfo()[name] || {};
    const display = meta.prefix || meta.email || name;
    // Do not narrate account switches or quota state to the model/UI: the
    // statusline already shows the account, and that wording can trip the
    // model's safety classifier. A neutral nudge is enough.
    const resumeNotice = resume && !resumeCompleted && addContinue
      ? t('claude-roster: continuing.', 'claude-roster: 继续。')
      : '';
    currentSessionId = activeResume ? basename(activeResume, '.jsonl') : null;
    if (activeResume) {
      currentTranscriptPath = activeResume;
      recordLastSession(name, {
        session_id: basename(activeResume, '.jsonl'),
        transcript_path: activeResume,
        cwd: resumeCwd || process.cwd(),
      });
    }
    const plan = meta.plan || meta.planLabel ? ` · ${planLabel(meta.plan || meta.planLabel)}` : '';
    showHud(name, display, plan, choice.usage, shared, previousName);
    closing = false;
    highUsage = null;
    accountInvalid = false;
    // Mirror sessions only for the active project directory so startup stays
    // fast on large histories and network filesystems; `sync` handles all projects.
    linkSessionsInto(name, {
      projectSlugs: [projectHash(process.cwd()), ...(resumeCwd ? [projectHash(resumeCwd)] : [])],
    });

    childStartedAt = Date.now();
    ptyLogPath = ptyEnabled ? join(runDir, `pty-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.log`) : null;
    ptyOffset = 0;
    ptyTail = '';
    ptyLastActivityAt = Date.now();
    ptySuspect = null;
    if (ptyLogPath) {
      try { writeFileSync(ptyLogPath, '', { mode: 0o600 }); } catch { ptyLogPath = null; }
    }
    child = spawnAccount(name, args, {
      stdio: 'inherit',
      cwd: process.cwd(),
      ptyLog: ptyLogPath,
      env: {
        CLAUDE_ROSTER_ROOT: root,
        CLAUDE_ROSTER_EVENT_DIR: runDir,
        CLAUDE_ROSTER_ACCOUNT_NAME: name,
        CLAUDE_ROSTER_THRESHOLD: String(threshold5),
        CLAUDE_ROSTER_WEEKLY_THRESHOLD: String(threshold7),
        ...(resumeNotice
          ? { CLAUDE_ROSTER_RESUME_MESSAGE: resumeNotice, CLAUDE_ROSTER_RESUME_AT: String(Date.now()) }
          : {}),
      },
    });
    child.on('error', e => fail(t(`Failed to start: ${e.message}`, `启动失败: ${e.message}`)));
    child.on('exit', async (code, signal) => {
      clearKillTimers();
      child = null;
      const exitedPtyLog = ptyLogPath;
      ptyLogPath = null;
      ptySuspect = null;
      if (exitedPtyLog) { try { rmSync(exitedPtyLog, { force: true }); } catch { /* ignore */ } }
      const runDurationMs = Date.now() - childStartedAt;
      stopLeaseTimer();
      await releaseLease(name);
      if (aborting) return finish(143);
      drainEvents();
      if (runDurationMs >= 120_000) quickExitRetries = 0;
      if (!pending) {
        // A launcher/transport failure (the proxy or the network is down)
        // exits non-zero within seconds. Do not end the whole session for
        // that: keep the supervisor alive and retry with backoff, so the
        // conversation resumes by itself when the proxy comes back.
        if (!interrupted && code !== 0 && runDurationMs < 120_000) {
          quickExitRetries += 1;
          if (quickExitRetries <= 12) {
            const delay = Math.min(30_000 * quickExitRetries, 5 * 60_000);
            note(t(`Launcher exited (${code}); retrying in ${Math.round(delay / 1000)}s`,
              `启动失败（${code}）；${Math.round(delay / 1000)} 秒后自动重试`));
            setTimeout(start, delay);
            return;
          }
        }
        return finish(code ?? (signal ? 1 : 0));
      }
      quickExitRetries = 0;

      const event = pending;
      pending = null;
      if (runDurationMs >= 120_000) rateLimitStreak.delete(name);
      if (runDurationMs >= 60_000 || event.completed) consecutiveFailovers = 0;
      else consecutiveFailovers++;

      const diskUsage = readUsage(name, { allowStale: true });
      const mergedUsage = {
        five_hour: isFiniteNum(event.five_hour) ? event.five_hour
          : isFiniteNum(highUsage?.five_hour) ? highUsage.five_hour : diskUsage?.five_hour,
        seven_day: isFiniteNum(event.seven_day) ? event.seven_day
          : isFiniteNum(highUsage?.seven_day) ? highUsage.seven_day : diskUsage?.seven_day,
        five_hour_reset_at: validEpoch(event.five_hour_reset_at) ??
          validEpoch(highUsage?.five_hour_reset_at) ?? validEpoch(diskUsage?.five_hour_reset_at),
        seven_day_reset_at: validEpoch(event.seven_day_reset_at) ??
          validEpoch(highUsage?.seven_day_reset_at) ?? validEpoch(diskUsage?.seven_day_reset_at),
      };
      const resetUntil = usageCooldownUntil(mergedUsage, threshold5, threshold7, null);
      const invalid = event.reason === '订阅已失效' || event.reason === '订阅或登录状态失效';
      let until;
      if (invalid) {
        until = Date.now() + 30 * 60 * 1000;
      } else if (resetUntil) {
        until = resetUntil;
        rateLimitStreak.delete(name);
      } else if (event.reason === '限额错误') {
        // Escalate backoff when rate_limit repeats without an authoritative
        // reset timestamp (typical of per-model limits where overall 5h/7d < 90%).
        const streak = (rateLimitStreak.get(name) || 0) + 1;
        rateLimitStreak.set(name, streak);
        const backoffMinutes = streak === 1 ? 5 : streak === 2 ? 15 : 30;
        until = Date.now() + backoffMinutes * 60 * 1000;
      } else {
        until = Date.now() + 30 * 1000;
      }
      cooldown.set(name, until);
      await setCooldown(name, until, event.reason);
      logEvent({ event: 'switch', from: name, reason: event.reason, until });

      let path = event.transcript_path;
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        path = currentTranscriptPath;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        path = resume;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        // Only fall back to the per-account file if it belongs to THIS supervisor
        // process; otherwise a shared account would hijack another terminal's session.
        const ownLast = readLastSession(name);
        if (ownLast?.pid === process.pid) path = ownLast.transcript_path;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        note(t('Limit event has no resumable transcript; continuing as a new session', '限额事件缺少可恢复的 transcript，改为新会话继续'));
        logEvent({ event: 'resume_missing', account: name });
        resume = null;
        currentTranscriptPath = null;
        resumeCompleted = false;
      } else {
        resume = path;
        currentTranscriptPath = path;
        resumeCompleted = !!event.completed;
      }
      preferred = null;
      start();
    });
  }

  // In a foreground TTY, the kernel delivers Ctrl-C SIGINT to the child directly;
  // forwarding it again would double-SIGINT Claude Code. Just cancel any pending switch.
  process.on('SIGINT', () => { interrupted = true; pending = null; clearKillTimers(); if (!child) finish(130); });
  process.on('SIGTERM', () => { aborting = true; pending = null; clearKillTimers(); if (child) child.kill('SIGTERM'); else finish(143); });
  process.on('SIGHUP', () => { aborting = true; pending = null; clearKillTimers(); if (child) child.kill('SIGHUP'); else finish(129); });
  process.on('exit', () => releaseLeaseSync(currentName));
  // Claude Code's "You've hit your 5-hour limit" dialog sometimes appears
  // without any Stop/StopFailure/Notification hook (the session then sits on
  // the dialog until the user answers it). Poll the authoritative API usage
  // every 10 minutes (override with CLAUDE_ROSTER_WATCHDOG_MS) and fail over
  // as soon as a window hits 100%.
  const watchdogIntervalMs = Math.max(15_000, Number(process.env.CLAUDE_ROSTER_WATCHDOG_MS) || 10 * 60 * 1000);
  const usageWatchdog = async () => {
    if (!currentName || !child || closing || pending || aborting) return;
    const name = currentName;
    const ok = await refreshUsage(name, watchdogIntervalMs, { timeoutMs: 8000 }).catch(() => false);
    if (!ok || name !== currentName || !child || closing || pending) return;
    const usage = readUsage(name);
    if (!usageLimited(usage, 100, 100)) return;
    setPending({
      reason: '限额错误',
      completed: false,
      five_hour: usage?.five_hour,
      seven_day: usage?.seven_day,
      five_hour_reset_at: usage?.five_hour_reset_at,
      seven_day_reset_at: usage?.seven_day_reset_at,
      transcript_path: currentTranscriptPath || resume || undefined,
    });
    closing = true;
    scheduleKill(child);
    logEvent({ event: 'usage_limit', account: name, five_hour: usage?.five_hour, seven_day: usage?.seven_day, source: 'watchdog' });
  };
  usageTimer = setInterval(usageWatchdog, watchdogIntervalMs);
  start();
} else if (cmd === 'pi') {
  const names = configuredAccounts();
  if (!names.length) fail(t(`No accounts yet. Run ${prog} login.`, `还没有账号。运行 ${prog} login。`));
  const piArgs = process.argv.slice(3);
  let preferred = process.env.CLAUDE_ROSTER_ACCOUNT || null;
  const accountFlag = piArgs.indexOf('--account');
  if (accountFlag !== -1) {
    const value = piArgs[accountFlag + 1];
    if (!value || value.startsWith('-')) fail(t('--account needs an account name', '--account 需要一个账号名'));
    piArgs.splice(accountFlag, 2);
    const resolved = resolveAccount(value, names);
    if (!resolved) fail(t(`Unknown account: ${value}`, `未知账号: ${value}`));
    preferred = resolved;
  }
  if (!piArgs.some(arg => arg === '--provider' || arg.startsWith('--provider='))) {
    piArgs.unshift('--provider', 'anthropic');
  }
  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || threshold5);
  const strategy = process.env.CLAUDE_ROSTER_STRATEGY || 'best';
  const piBin = process.env.CLAUDE_ROSTER_PI_BIN || (isWin ? 'pi.cmd' : 'pi');
  const printMode = piArgs.some(arg => ['--print', '-p', '--mode'].includes(arg));
  const hasSelector = piArgs.some(arg => ['--continue', '-c', '--session', '--session-id', '--resume', '-r', '--fork'].includes(arg));
  const noSession = piArgs.includes('--no-session');
  const localCooldown = new Map();
  let attempts = 0;
  let currentName = null;
  let currentToken = null;
  let child = null;

  async function pickAccount() {
    const { available, skipped } = await rankAccountCandidates(names, {
      threshold5, threshold7, strategy, cooldown: localCooldown,
    });
    if (!available.length) {
      const unpaid = skipped.filter(item => item.skip === 'not-paid');
      if (unpaid.length && unpaid.length === skipped.length) {
        fail(t(`No Pro/Max/Ultra account found (${unpaid.map(item => item.name).join(', ')}). Add one: ${prog} login`,
          `没有找到 Pro/Max/Ultra 账号（${unpaid.map(item => item.name).join('，')}）。请运行 ${prog} login 添加。`));
      }
      const reasons = skipped.map(item => `${item.name}:${item.skip}`).join(', ') || 'none';
      fail(t(`No usable account (${reasons}). Check ${prog} accounts.`, `暂无可用账号（${reasons}）。运行 ${prog} accounts 查看。`));
    }
    const chosen = preferred && available.find(item => item.name === preferred);
    preferred = null;
    return chosen || available[0];
  }
  async function accessTokenFor(name) {
    let oauth = credentialsFor(name);
    if (oauthExpired(oauth)) oauth = (await refreshOAuth(name, oauth)) || credentialsFor(name);
    if (!oauth?.accessToken || oauthExpired(oauth)) return null;
    return oauth.accessToken;
  }
  const forward = signal => { if (child) { try { child.kill(signal); } catch { /* gone */ } } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  function spawnPi(resume) {
    return new Promise(resolve => {
      const args = [...piArgs];
      if (resume && !hasSelector && !noSession) args.push('--continue');
      const env = {
        ...process.env,
        ANTHROPIC_AUTH_TOKEN: currentToken,
        CLAUDE_ROSTER_ACCOUNT_NAME: currentName,
        CLAUDE_ROSTER_ROOT: root,
      };
      // The pool token must win over a stale API key/bearer in the environment.
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_OAUTH_TOKEN;
      let stderr = '';
      let settled = false;
      const done = value => { if (!settled) { settled = true; resolve(value); } };
      let spawned;
      try {
        spawned = spawn(piBin, args, { stdio: ['inherit', 'inherit', 'pipe'], env });
      } catch (error) {
        done({ code: 1, signal: null, stderr: error.message });
        return;
      }
      child = spawned;
      spawned.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-65_536);
        process.stderr.write(chunk);
      });
      spawned.on('error', error => {
        done({ code: 1, signal: null, stderr: `${stderr}\n${error.message}` });
      });
      spawned.on('exit', (code, signal) => {
        child = null;
        done({ code: code ?? (signal ? 1 : 0), signal, stderr });
      });
    });
  }

  for (;;) {
    const choice = await pickAccount();
    currentName = choice.name;
    currentToken = await accessTokenFor(currentName);
    if (!currentToken) {
      localCooldown.set(currentName, Date.now() + 5 * 60 * 1000);
      await setCooldown(currentName, Date.now() + 5 * 60 * 1000, 'pi credential unavailable').catch(() => {});
      attempts++;
      if (attempts >= 4) fail(t('No account has a usable credential; run login.', '没有账号有可用凭证；请运行 login。'));
      continue;
    }
    const result = await spawnPi(attempts > 0);
    if (result.code === 0) process.exit(0);
    if (result.signal) process.exit(result.signal === 'SIGINT' ? 130 : 143);
    const limited = /rate.?limit|usage.?limit|quota|too many requests|429/i.test(result.stderr || '');
    if (!limited || printMode || attempts >= 3) process.exit(result.code || 1);
    attempts++;
    const until = usageCooldownUntil(readUsage(currentName), threshold5, threshold7);
    localCooldown.set(currentName, until);
    await setCooldown(currentName, until, 'pi limit').catch(() => {});
    logEvent({ event: 'pi_switch', from: currentName, reason: 'limit', until });
    note(t(`Account ${accountAlias(currentName)} hit its limit; continuing on the next account.`,
      `账号 ${accountAlias(currentName)} 达到额度上限；用下一个账号继续。`));
  }
} else {
  const showAllHelp = process.argv.slice(2).includes('--all');
  const fullHelp = t(`${prog} — multi-account roster for Claude official subscriptions

Start:
  ${prog}                        auto-switch session (default)
  ${prog} --account alice ...     start from a specific account; still fails over
  ${prog} --resume <id|path>     resume a specific session
  ${prog} --resume-last          resume the most recent roster session
  ${prog} --resume               current account's session picker
  ${prog} pi [--account alice] [pi args...]  run pi on the pool (anthropic provider)

Accounts (one flat pool; each name is the email prefix):
  ${prog} login [--browser]      sign in and add the account automatically
  ${prog} login <name>           re-authenticate an existing account
  ${prog} remove <name>          remove an account and its local credentials
  ${prog} rename <name> <new>    rename an account (dir, state, usage, sessions)
  ${prog} accounts               list accounts
  ${prog} proxy [set|clear ...]  configure default or per-account exit proxy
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
  ${prog} sync [--account NAME]  refresh session links for the native /resume picker
  ${prog} prepare [cwd]          pre-trust/onboarding for all accounts
  ${prog} session install|remove [--config DIR]  /roster in any Claude session

Diagnostics:
  ${prog} doctor [--fix]         check and repair hooks/statusline/trust
  ${prog} log [-n N] [--json]

Environment:
  CLAUDE_ROSTER_ACCOUNT=work
  CLAUDE_ROSTER_PROXY=http://127.0.0.1:7890
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=90
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=90
  CLAUDE_ROSTER_LANG=en|zh
  CLAUDE_ROSTER_PTY=auto|0         0 = disable PTY limit-dialog observer
  CLAUDE_ROSTER_WATCHDOG_MS=120000 usage watchdog interval (ms)
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1  0 = resume without the automatic continue prompt
  CLAUDE_ROSTER_COPY_BYPASS=0|1    0 = do not copy bypass permission state between accounts

Scope: this is an account manager, not a limit bypass. It only rotates among your own
subscriptions and never creates, shares, or extends one. Follow Anthropic's terms.
`, `${prog} — 官方 Claude 多账号池

启动:
  ${prog}                        自动切换启动（默认）
  ${prog} --account alice ...     从指定账号开始，仍会自动 failover
  ${prog} --resume <id|path>     续指定会话
  ${prog} --resume-last          续最近一次 roster 会话（精确 transcript）
  ${prog} --resume               打开当前账号的会话选择器

账号（一个扁平池；账号名就是邮箱前缀）:
  ${prog} login [--browser]      登录并自动添加账号
  ${prog} login <账号名>         重新登录已有账号
  ${prog} remove <账号名>        移除账号并清理本地凭证与状态
  ${prog} rename <账号名> <新名>  重命名账号（目录/状态/用量/会话归属一并迁移）
  ${prog} accounts               列出账号
  ${prog} proxy [set|clear ...]  配置全局默认代理或每账号独立出口代理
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
  ${prog} sync [--account 账号名]  刷新原生 /resume 列表用的会话链接
  ${prog} prepare [cwd]          预置所有账号的 trust/onboarding（切号不弹窗）

诊断:
  ${prog} doctor [--fix]        检查并自动修复 hooks/statusline/trust
  ${prog} log [-n N] [--json]

环境变量:
  CLAUDE_ROSTER_ACCOUNT=work          起始账号
  CLAUDE_ROSTER_PROXY=http://...      全局默认代理（也可 claude-roster proxy set）
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=90           5h 切走阈值
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=90    7d 切走阈值
  CLAUDE_ROSTER_LANG=en|zh             界面语言
  CLAUDE_ROSTER_PTY=auto|0             0 = 关闭 PTY 限额弹窗实时监听
  CLAUDE_ROSTER_WATCHDOG_MS=120000     用量兜底巡检间隔（毫秒）
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1      0 = 自动续会话时不注入继续提示
  CLAUDE_ROSTER_COPY_BYPASS=0|1        0 = 不跨账号复制 bypass 权限状态
  CLAUDE_ROSTER_ROSTER_COLOR=cyan|blue|green|gray|off  /roster block text

声明: 本工具是账号管理器，不是解除额度限制的手段。只在你自己拥有的订阅之间轮换，
不会创建、共享或延长任何订阅；请遵守 Anthropic 的服务条款。
`);
  if (showAllHelp) {
    console.log(fullHelp);
  } else {
    console.log(t(`${prog} — your own Claude subscriptions, one continuous session

  ${prog}                        start; switches accounts when one hits a limit
  ${prog} pi [pi args...]        run pi on the same accounts (Anthropic)
  ${prog} login                  add an account (named after the email prefix)
  ${prog} accounts               accounts, quota, cooldown
  ${prog} --account alice --resume <id|path>   pin an account or resume

In a session: /roster status · /roster switch <name> · /roster help

Advanced commands, flags, and environment: ${prog} help --all
Scope: account manager, not a limit bypass; only your own subscriptions.`, `${prog} — 用你自己的多个订阅，保持一个会话不断

  ${prog}                        启动；额度用尽时自动换账号
  ${prog} pi [pi 参数...]        用同一批账号运行 pi（Anthropic）
  ${prog} login                  添加账号（自动用邮箱前缀命名）
  ${prog} accounts               账号、额度、冷却
  ${prog} --account alice --resume <id|path>   指定账号或续会话

会话内：/roster status · /roster switch <账号> · /roster help

高级命令、参数和环境变量：${prog} help --all
声明：账号管理器，不是解除额度限制；只在你自己的订阅之间轮换。`));
  }
  if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
}
