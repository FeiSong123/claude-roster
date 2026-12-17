// Operations & diagnostics: proxy, doctor, log.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  claudeBin, ensureDir, fail, hasWrapper, isoTime, logFile, planLabel, prog,
  root, t, wrapper,
} from './env.mjs';
import { accountAlias, configuredAccounts, leaseAlive, readState, resolveAccount } from './state.mjs';
import { proxyForAccount, readConfig, redactProxyUrl, validProxyUrl, writeConfig } from './config.mjs';
import { authError, classifyAuthError, credentialsFor, curlExec, oauthExpired } from './oauth.mjs';
import { hookStatus, inspectAccount, installHook, isPaidAccount, prepareAccount } from './hooks.mjs';
import { readUsage, usageDisplay } from './usage.mjs';
import { linkSessionsInto, readLastSession } from './sessions.mjs';

export function cmdProxy() {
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
      if (!validProxyUrl(url)) fail(t(`Invalid proxy URL: ${redactProxyUrl(url)}`, `无效的代理地址: ${redactProxyUrl(url)}`));
      const cfg = readConfig();
      cfg.proxy = url;
      writeConfig(cfg);
      console.log(t(`Default proxy set to ${redactProxyUrl(url)}`, `默认代理已设为 ${redactProxyUrl(url)}`));
    } else if (rest.length === 2) {
      const [requested, rawUrl] = rest;
      const url = rawUrl.trim();
      const resolved = resolveAccount(requested, configuredAccounts());
      if (!resolved) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
      if (!validProxyUrl(url)) fail(t(`Invalid proxy URL: ${redactProxyUrl(url)}`, `无效的代理地址: ${redactProxyUrl(url)}`));
      const cfg = readConfig();
      cfg.accountProxies[resolved] = url;
      writeConfig(cfg);
      console.log(t(`Proxy for ${accountAlias(resolved)} set to ${redactProxyUrl(url)}`, `${accountAlias(resolved)} 的独立代理已设为 ${redactProxyUrl(url)}`));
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
      return { name, alias: accountAlias(name), proxy: redactProxyUrl(eff.url), source: eff.source, dedicated: !!cfg.accountProxies[name] };
    });
    // Display-only copies: never write these back to config.json.
    const shownDef = { ...def, url: redactProxyUrl(def.url) };
    if (json) {
      const shownCfg = {
        ...cfg,
        proxy: redactProxyUrl(cfg.proxy),
        accountProxies: Object.fromEntries(Object.entries(cfg.accountProxies || {}).map(([k, v]) => [k, redactProxyUrl(v)])),
      };
      console.log(JSON.stringify({ default: shownDef, config: shownCfg, accounts: rows }, null, 2));
    } else {
      console.log(t(`default: ${shownDef.url ? `${shownDef.url} (${def.source})` : '(none)'}`,
        `默认代理: ${shownDef.url ? `${shownDef.url}（${def.source}）` : '（未配置）'}`));
      for (const row of rows) {
        const tag = row.dedicated ? t(' [dedicated]', ' [独立代理]') : '';
        console.log(`  ${row.alias} → ${row.proxy || t('(direct)', '（直连）')}${tag}`);
      }
    }
  } else {
    fail(t(`Unknown proxy action: ${sub}. Run ${prog} proxy --help.`, `未知 proxy 子命令: ${sub}。运行 ${prog} proxy --help 查看用法。`));
  }
}

export async function cmdDoctor() {
  const args = process.argv.slice(3);
  const fix = args.includes('--fix');
  const json = args.includes('--json');
  // In --json mode stdout carries only the final JSON object.
  const say = json ? () => {} : (...line) => console.log(...line);
  const names = configuredAccounts();
  const state = readState();
  const issues = [];
  const report = {
    ok: true, root, launcher: hasWrapper ? wrapper : claudeBin,
    proxies: [], accounts: [], last: null, issues,
  };
  say(`root:    ${root}`);
  say(`launcher: ${hasWrapper ? wrapper : `${claudeBin} (direct)`}`);
  if (!hasWrapper) {
    try { execFileSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 10000 }); }
    catch { issues.push(t(`Cannot find Claude Code: ${claudeBin}`, `找不到 Claude Code: ${claudeBin}`)); }
  }
  say(`accounts: ${names.length ? names.map(accountAlias).join(', ') : t('(none yet)', '(还没有账号)')}`);
  if (fix && names.length) {
    ensureDir(root);
    for (const name of names) installHook(name);
    for (const name of names) prepareAccount(name, process.cwd(), null, names, true);
    for (const name of names) linkSessionsInto(name);
    say(t('Auto-repair: hooks / statusline / trust / onboarding / session links', '自动修复: hooks / statusline / trust / onboarding / 会话链接'));
  } else if (fix) {
    say(t(`Auto-repair skipped: no accounts yet; run ${prog} login`, `自动修复跳过: 还没有账号，先运行 ${prog} login`));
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
      const shown = redactProxyUrl(proxy);
      try {
        const code = curlExec(['-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_code}', '--proxy', proxy, 'https://api.anthropic.com/v1/models'], { encoding: 'utf8' }).trim();
        const ok = ['200', '401', '403'].includes(code);
        report.proxies.push({ url: shown, labels, status: code || null, ok });
        say(`proxy:    ${shown}${tag} → api.anthropic.com ${code || 'no-code'}`);
        if (!ok) issues.push(t(`Proxy ${shown}${tag} cannot reach api.anthropic.com`, `代理 ${shown}${tag} 到不了 api.anthropic.com`));
      } catch (error) {
        // curl failures echo the argv (including --proxy <url>); mask it there too.
        const message = String(error.message || '').split(proxy).join(shown);
        report.proxies.push({ url: shown, labels, status: null, ok: false, error: message });
        say(t(`proxy:    ${shown}${tag} → check failed (${message})`, `proxy:    ${shown}${tag} → 检查失败（${message}）`));
        issues.push(t(`Proxy ${shown}${tag} check failed`, `代理 ${shown}${tag} 检查失败`));
      }
    }
  } else {
    say(hasWrapper
      ? t('proxy:    (not set; the wrapper configures it)', 'proxy:    (未配置，依赖 wrapper 内部设置)')
      : t(`proxy:    (not set; run ${prog} proxy set <url> or set HTTPS_PROXY)`, `proxy:    (未配置；可运行 ${prog} proxy set <url> 或设置 HTTPS_PROXY)`));
  }
  for (const name of names) {
    const alias = accountAlias(name);
    const status = await inspectAccount(name);
    const hooks = hookStatus(name);
    const rawUsage = readUsage(name);
    const usage = usageDisplay(rawUsage);
    const cooldown = Number(state.accounts?.[name]?.cooldown_until || 0);
    const inUse = leaseAlive(state.accounts?.[name]?.lease);
    const problem = authError(name);
    const oauth = credentialsFor(name);
    const authKind = classifyAuthError(problem);
    const onHold = authKind === 'on_hold';
    const billing = authKind === 'billing';
    const suspended = authKind === 'suspended';
    const accountIssues = [];
    const addIssue = message => { accountIssues.push(message); issues.push(message); };
    const parts = [];
    parts.push(status ? (status.loggedIn ? `${status.email || t('(no email)', '(无邮箱)')} (${planLabel(status.planTier || status.subscriptionType)})` : t('not signed in', '未登录')) : t('unverified', '无法核实'));
    parts.push(usage ? usage : t('no usage cache', '无用量缓存'));
    if (problem) parts.push(suspended ? t('suspended', '疑似封号/禁用') : billing ? t('billing', '订阅欠费') : onHold ? t('on hold', '已暂停') : t('re-login', '需重新登录'));
    if (cooldown > Date.now()) parts.push(t(`cooldown until ${isoTime(cooldown)}`, `冷却至 ${isoTime(cooldown)}`));
    if (inUse) parts.push(t('in use', '使用中'));
    say(`[${alias}] ${parts.join(' | ')}`);
    if (!hooks.ok) {
      say(t(`  hooks: missing ${hooks.missing.join(', ')} (run doctor --fix)`, `  hooks: 缺失 ${hooks.missing.join(', ')}（运行 doctor --fix 修复）`));
      addIssue(t(`${alias} hooks incomplete`, `${alias} hooks 不完整`));
    } else {
      say('  hooks: ok');
    }
    let credentials = oauth?.accessToken ? 'ok' : 'missing';
    if (problem) {
      const since = problem.at ? ` @ ${isoTime(Number(problem.at))}` : '';
      say(t(`  auth: ${suspended ? 'account disabled/suspended' : billing ? 'billing past due' : onHold ? 'account on hold' : 'refresh failed'} — ${problem.error}${since}`,
        `  auth: ${suspended ? '账号疑似封号/禁用' : billing ? '订阅欠费' : onHold ? '账号已暂停' : '刷新失败'} — ${problem.error}${since}`));
      addIssue(suspended
        ? t(`${alias} appears suspended/disabled: verify at https://claude.ai (do not repeatedly retry login), or run ${prog} remove ${name}`,
          `${alias} 疑似封号/禁用：请到 https://claude.ai 确认（不要反复重试登录），或运行 ${prog} remove ${name}`)
        : billing
        ? t(`${alias} payment past due (403): settle it at https://claude.ai/settings/billing, then run ${prog} login ${name}, or remove it with ${prog} remove ${name}`,
          `${alias} 订阅欠费 (403)：请到 https://claude.ai/settings/billing 处理后运行 ${prog} login ${name}，或用 ${prog} remove ${name} 移除`)
        : onHold
        ? t(`${alias} is on hold: renew the subscription then run ${prog} login ${name}, or remove it with ${prog} remove ${name}`,
          `${alias} 已被暂停：续订后运行 ${prog} login ${name}，或用 ${prog} remove ${name} 移除`)
        : t(`${alias} needs re-login: run ${prog} login ${name}`, `${alias} 需要重新登录：运行 ${prog} login ${name}`));
    } else if (status?.loggedIn && !oauth?.accessToken) {
      credentials = 'unreadable';
      say(t('  credentials: unreadable; run login <account> to refresh them',
        '  credentials: 无法读取；请运行 login <账号> 重新登录'));
      addIssue(t(`${alias} credential not readable (re-login required)`, `${alias} 凭证不可读（需要重新登录）`));
    } else if (status?.loggedIn && oauth && oauthExpired(oauth) && !oauth.refreshToken) {
      credentials = 'expired';
      say(t('  credentials: access token expired and no refresh token; run login <account>',
        '  credentials: access token 已过期且没有 refresh token；请运行 login <账号>'));
      addIssue(t(`${alias} credential expired without refresh token: run ${prog} login ${name}`,
        `${alias} 凭证已过期且无 refresh token：运行 ${prog} login ${name}`));
    }
    if (!status) addIssue(t(`${alias} unverified (proxy or login problem)`, `${alias} 无法核实（代理或登录问题）`));
    else if (!status.loggedIn) addIssue(t(`${alias} not signed in`, `${alias} 未登录`));
    else if (!isPaidAccount(status)) addIssue(t(`${name} is not Pro/Max/Ultra`, `${name} 不是 Pro/Max/Ultra`));
    report.accounts.push({
      name, alias,
      loggedIn: status ? !!status.loggedIn : null,
      email: status?.email || null,
      plan: status ? (status.planTier || status.subscriptionType || null) : null,
      paid: status ? isPaidAccount(status) : null,
      hooks: hooks.ok ? 'ok' : { missing: hooks.missing },
      credentials,
      authError: problem ? { error: problem.error, at: problem.at || null, kind: authKind, onHold, billing, suspended } : null,
      usage: rawUsage,
      cooldownUntil: cooldown > Date.now() ? cooldown : null,
      inUse,
      issues: accountIssues,
    });
  }
  const last = readLastSession();
  report.last = last || null;
  if (last) say(`last:    ${accountAlias(last.account)} ${last.session_id} @ ${isoTime(last.updated_at)}`);
  else say(t('last:    (none)', 'last:    (无)'));
  report.ok = issues.length === 0;
  if (issues.length) {
    say(t(`\nFound ${issues.length} issue(s):`, `\n发现 ${issues.length} 个问题:`));
    issues.forEach(issue => say(`  - ${issue}`));
    process.exitCode = 1;
  } else {
    say(t('\nAll checks passed.', '\n检查通过。'));
  }
  if (json) console.log(JSON.stringify(report, null, 2));
}

export function cmdLog() {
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
}
