#!/usr/bin/env node
// claude-roster — multi-account supervisor for Claude Code official subscriptions.
//
// Claude Code owns every OAuth login. This tool keeps one CLAUDE_CONFIG_DIR per
// account, picks a usable account, and fails over at turn boundaries by resuming
// the exact transcript path reported by Claude Code's hooks.
//
// Architecture:
//   src/env.mjs          paths, i18n, atomic JSON, file locks, logging, formatting
//   src/state.mjs        account registry, metadata, cooldowns, leases
//   src/config.mjs       proxy config, runtime mirroring, PTY helpers, spawn
//   src/oauth.mjs        Keychain/file credentials, OAuth refresh, curl wrappers
//   src/hooks.mjs        Claude Code hooks, statusline, trust/onboarding prep
//   src/usage.mjs        usage cache, quota math, API polling, candidate ranking
//   src/sessions.mjs     cross-account hard-linked sessions, transcripts, tmux panes
//   src/session-hook.mjs in-session /roster* slash commands (0 tokens)
//   src/supervisor.mjs   L2 failover loop (hooks + PTY observer + async watchdog)
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync, closeSync, copyFileSync, cpSync, createReadStream, existsSync,
  openSync, readFileSync, renameSync, rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface as createReadline } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import {
  accountsFile, accountsInfoFile, claudeBin, colorBar, ensureDir, ensureLauncher,
  fail, hasWrapper, humanSize, isFiniteNum, isWin, isoTime, lastSessionDir, logEvent,
  logFile, note, paint, planLabel, prog, readJson, resetLabel, root, self, t, toolVersion,
  usageBar, usageColor, usageDir, validEpoch, withStateLock, wrapper, writeJsonAtomic,
} from './src/env.mjs';
import {
  accountAlias, accountLabel, accounts, configuredAccounts, leaseAlive, profile,
  readAccountsInfo, readState, rememberAccount, resolveAccount, setCooldown, writeState,
} from './src/state.mjs';
import {
  proxyForAccount, readConfig, spawnAccount, usageProxy, validProxyUrl, writeConfig,
} from './src/config.mjs';
import {
  authError, authErrorFile, clearAuthError, credentialsFor, forgetKeychain, noBrowserBinDir,
  oauthExpired, readCredentialStores, refreshOAuth, saveOAuth, curlExec,
} from './src/oauth.mjs';
import {
  hookStatus, inspectAccount, installHook, installSessionHook, isPaidAccount,
  prepareAccount, readAuthStatus, removeSessionHook,
} from './src/hooks.mjs';
import {
  finalizeNewAccount, rankAccountCandidates, readUsage, recoverPendingLogin,
  refreshStaleUsage, refreshUsage, statusUsage, usageAge, usageCooldownUntil,
  usageDisplay, usageFile, usageLimited,
} from './src/usage.mjs';
import {
  claudeConfigDir, configLabel, findSessionById, linkSessionsInto, listJsonlFiles,
  listSessions, listTmuxPanes, projectHash, readLastSession, readSessionOrigins,
  sessionCwd, sessionOriginsFile, sessionsFor,
} from './src/sessions.mjs';
import { runSessionHook } from './src/session-hook.mjs';
import { runSupervisor } from './src/supervisor.mjs';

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
if (!sessionHookMode && ['--version', '-v', 'version'].includes(process.argv[2])) {
  console.log(`${prog} ${toolVersion()}`);
  process.exit(0);
}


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

// Interactive first-run onboarding: when a human runs `claude-roster` on an
// interactive TTY with zero accounts configured, offer to sign in immediately
// instead of failing cold. Non-TTY/scripts keep the fast exit-1 quickstart.
async function promptFirstLogin() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(t(
      'No accounts configured yet. Sign in to add your first Claude subscription now? [Y/n] ',
      '还没有配置账号。现在登录添加第一个 Claude 官方订阅账号吗？[Y/n] '
    ));
    return !/^n/i.test(String(answer || '').trim());
  } finally {
    rl.close();
  }
}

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
  if (!configuredAccounts().length && await promptFirstLogin()) {
    const loginProc = spawn(process.execPath, [self, 'login'], {
      stdio: 'inherit',
      env: process.env,
    });
    const code = await new Promise(resolve => loginProc.on('exit', c => resolve(c ?? 1)));
    if (code !== 0 || !configuredAccounts().length) process.exit(code || 1);
  }
  runSupervisor(forwardedArgs);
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

