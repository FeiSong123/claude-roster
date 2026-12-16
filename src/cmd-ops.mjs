// Operations & diagnostics: proxy, doctor, log.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  claudeBin, ensureDir, fail, hasWrapper, isoTime, logFile, planLabel, prog,
  root, t, wrapper,
} from './env.mjs';
import { accountAlias, configuredAccounts, leaseAlive, readState, resolveAccount } from './state.mjs';
import { proxyForAccount, readConfig, validProxyUrl, writeConfig } from './config.mjs';
import { credentialsFor, curlExec } from './oauth.mjs';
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
}

export async function cmdDoctor() {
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
