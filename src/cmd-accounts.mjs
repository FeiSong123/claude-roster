// Account lifecycle & quota views: login, accounts/limits, status, dashboard, usage, remove, rename.
import { closeSync, existsSync, openSync, renameSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  accountsFile, accountsInfoFile, colorBar, ensureDir, ensureLauncher, fail,
  isFiniteNum, isoTime, lastSessionDir, logEvent, note, paint, planLabel, prog,
  readJson, resetLabel, root, t, usageBar, usageColor, usageDir, validEpoch,
  withStateLock, writeJsonAtomic,
} from './env.mjs';
import {
  accountAlias, accountLabel, accounts, configuredAccounts, leaseAlive, profile,
  readAccountsInfo, readState, rememberAccount, resolveAccount, writeState,
} from './state.mjs';
import { readConfig, spawnAccount, usageProxy, writeConfig } from './config.mjs';
import {
  authError, authErrorFile, classifyAuthError, clearAuthError, credentialsFor, forgetKeychain,
  noBrowserBinDir, readCredentialStores, saveOAuth,
} from './oauth.mjs';
import { inspectAccount, isPaidAccount, readAuthStatus } from './hooks.mjs';
import {
  finalizeNewAccount, recoverPendingLogin, refreshStaleUsage, refreshUsage,
  statusUsage, usageAge, usageDisplay, usageFile, usageLimited, readUsage,
} from './usage.mjs';
import { readSessionOrigins, sessionOriginsFile } from './sessions.mjs';

export async function cmdLogin() {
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
}

export function cmdAccountsBrief() {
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
}

// Red `[suspended]` / `[billing / 403]` / `[on hold]` / `[re-login]` marker for status lines.
function authStatusMark(problem) {
  const kind = classifyAuthError(problem);
  if (!kind) return '';
  return paint('31', kind === 'suspended' ? t(' [suspended]', ' [疑似封号/禁用]')
    : kind === 'billing' ? t(' [billing / 403]', ' [订阅欠费]')
    : kind === 'on_hold' ? t(' [on hold]', ' [订阅到期/受限]')
      : t(' [re-login]', ' [需重新登录]'));
}
// Plain status-column label for an auth status kind, or null.
function authStatusLabel(status) {
  return status === 'suspended' ? 'suspended' : status === 'billing' ? 'billing' : status === 'on_hold' ? 'on hold' : status === 'relogin' ? 're-login' : null;
}
const AUTH_STATUSES = new Set(['suspended', 'billing', 'on_hold', 'relogin']);

export async function cmdStatus() {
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
      const authMark = authStatusMark(authProblem);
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
      const authMark = authStatusMark(authProblem);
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
}

export async function cmdAccounts(cmd) {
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
    const statusKind = classifyAuthError(authProblem)
      || (until > Date.now() ? 'cooldown' : active ? 'active' : 'standby');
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
      const statePlain = authStatusLabel(row.status)
        || (row.cooldown_until ? `cooldown ${isoTime(row.cooldown_until)}`
        : row.active ? 'active' : 'standby');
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
    if (authRows.length) {
      const byKind = kind => rows.filter(row => row.status === kind).map(row => String(row.display).slice(0, 19));
      const suspended = byKind('suspended');
      const billing = byKind('billing');
      const onHold = byKind('on_hold');
      const relogin = byKind('relogin');
      if (suspended.length) console.log(paint('31', t(
        `\n! suspended: ${suspended.join(', ')} — account disabled/banned; verify at https://claude.ai before retrying login, or remove with ${prog} remove <account>`,
        `\n! 疑似封号/禁用：${suspended.join('，')} —— 账号被禁用/封禁；请先到 https://claude.ai 确认再尝试登录（不要反复重试），或用 ${prog} remove <账号> 移除`)));
      if (billing.length) console.log(t(
        `\n! billing: ${billing.join(', ')} — payment past due (403); settle it at https://claude.ai/settings/billing, then run ${prog} login <account> (or ${prog} remove <account>)`,
        `\n! 订阅欠费：${billing.join('，')} —— 付款逾期 (403)；请到 https://claude.ai/settings/billing 处理后运行 ${prog} login <账号>（或 ${prog} remove <账号>）`));
      if (onHold.length) console.log(t(
        `\n! on hold: ${onHold.join(', ')} — subscription expired/restricted; renew it, then run ${prog} login <account>`,
        `\n! 订阅到期/受限：${onHold.join('，')}；续订后运行 ${prog} login <账号>`));
      if (relogin.length) console.log(t(
        `\n! re-login: ${relogin.join(', ')} — sign-in expired; run ${prog} login <account>`,
        `\n! 需重新登录：${relogin.join('，')}；运行 ${prog} login <账号>`));
    }
    const cooled = rows.filter(row => row.cooldown_until).length;
    if (cooled) console.log(t(`\n${cooled}/${rows.length} accounts cooling down`, `\n${cooled}/${rows.length} 个账号在冷却中`));
  }
  }
}

export function cmdDashboard() {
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
      const status = classifyAuthError(authProblem)
        || (until > Date.now() ? 'cooldown' : active ? 'active' : 'standby');
      return {
        name,
        who: meta.prefix || meta.email || name,
        plan: meta.plan ? planLabel(meta.plan) : (meta.planLabel || '?'),
        usage,
        stale,
        auth_error: authProblem?.error || null,
        status,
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
      let status = row.status === 'active' ? paint('32', 'active')
        : row.status === 'standby' ? paint('90', 'standby')
          : AUTH_STATUSES.has(row.status) ? paint('31', authStatusLabel(row.status))
            : paint('31', row.status);
      const authStatus = AUTH_STATUSES.has(row.status);
      if (row.cooldown_until && !authStatus) status = paint('31', `cool ↻${resetLabel(Math.floor(row.cooldown_until / 1000))}`);
      if (row.stale) status += paint('33', ' *');
      if (row.auth_error && !authStatus) status += paint('31', ' login');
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
      if (rows.some(row => row.status === 'suspended')) {
        lines.push(t('suspended = account disabled/banned; verify at https://claude.ai (do not repeatedly retry login), or claude-roster remove <account>',
          'suspended = 账号疑似封号/禁用；请到 https://claude.ai 确认（不要反复重试登录），或运行 claude-roster remove <账号>'));
      }
      if (rows.some(row => row.status === 'billing')) {
        lines.push(t('billing = payment past due (403); settle at https://claude.ai/settings/billing, then claude-roster login <account>',
          'billing = 订阅欠费 (403)；请到 https://claude.ai/settings/billing 处理后运行 claude-roster login <账号>'));
      }
      lines.push(t('status: billing / suspended / on hold / re-login = account unavailable; on hold / re-login: run claude-roster login <account>',
        '状态：billing / suspended / on hold / re-login = 账号不可用；on hold / re-login：运行 claude-roster login <账号>'));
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
}

export async function cmdUsage() {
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
  const state = readState();
  const currentName = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(process.env.CLAUDE_CONFIG_DIR || '')?.[1]) ||
    process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '';
  const names = inUse
    ? allNames.filter(name => leaseAlive(state.accounts?.[name]?.lease) || name === currentName)
    : allNames;
  const info = readAccountsInfo();
  const results = [];
  for (let i = 0; i < names.length; i++) {
    if (i > 0) await new Promise(resolve => setTimeout(resolve, 1500));
    const name = names[i];
    const ok = await refreshUsage(name, maxAgeMs);
    const usage = readUsage(name);
    // A machine-readable report should say which account failed and why instead
    // of only returning ok:false (e.g. pro4: account_on_hold from the token endpoint).
    // A billing / suspended auth-error survives a successful refresh (the usage
    // endpoint can still answer 200 for such accounts), so report
    // the recorded problem whenever it exists.
    const problem = authError(name);
    const entry = { name, ok, usage };
    if (!ok) entry.error = problem?.error || t('refresh failed', '刷新失败');
    const until = Number(state.accounts?.[name]?.cooldown_until || 0);
    const cooling = until > Date.now();
    const active = leaseAlive(state.accounts?.[name]?.lease);
    const meta = info[name] || {};
    entry.status = classifyAuthError(problem) || (cooling ? 'cooldown' : active ? 'active' : 'standby');
    entry.auth_error = problem?.error || null;
    entry.cooldown_until = cooling ? until : null;
    entry.cooldown_reason = cooling ? (state.accounts?.[name]?.cooldown_reason || null) : null;
    entry.stale = !usage && !!readUsage(name, { allowStale: true });
    entry.plan = meta.plan ? planLabel(meta.plan) : (meta.planLabel || null);
    entry.active = active;
    results.push(entry);
  }
  if (printAccounts) {
    for (const item of results) console.log(item.name);
  } else if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (!quiet) {
    for (const item of results) {
      const detail = item.error ? ` (${item.error})`
        : item.status === 'billing' ? ` (${t('billing / 403', '订阅欠费')}: ${item.auth_error})`
          : item.status === 'suspended' ? ` (${t('suspended', '疑似封号/禁用')}: ${item.auth_error})` : '';
      console.log(`${item.name} → ${usageDisplay(item.usage) || (item.ok ? t('no usage', '无用量') : t('refresh failed', '刷新失败'))}${detail}`);
    }
  }
  // With --json the report itself succeeded even when one account could not be
  // refreshed; callers read per-row ok/error. Only the human output signals failure.
  process.exitCode = json ? 0 : (results.some(item => !item.ok && !item.usage) ? 1 : 0);
}

export async function cmdRemove() {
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
}

export async function cmdRename() {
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
}
