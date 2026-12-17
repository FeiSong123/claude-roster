// Usage cache math, authoritative API polling, candidate ranking, and login finalization.
import { rmSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  colorBar, isFiniteNum, logEvent, note, paint, resetLabel, t, usageColor,
  usageDir, validEpoch, writeJsonAtomic, readJson, accountsFile, prog,
} from './env.mjs';
import {
  configuredAccounts, emailPrefix, freeAccountName, leaseAlive, profile,
  readAccountsInfo, readState, rememberAccount,
} from './state.mjs';
import { usageProxy } from './config.mjs';
import {
  authError, classifyAuthError, clearAuthError, credentialsFor, forgetKeychain, oauthExpired,
  refreshOAuth, requestUsage, saveOAuth,
} from './oauth.mjs';
import {
  installHook, inspectAccount, isPaidAccount, pendingLoginFile, readAuthStatus,
} from './hooks.mjs';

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
    // Accounts flagged on-hold / needing re-login are not worth the startup
    // budget; explicit `usage` and `login` commands still handle them.
    if (authError(name)) return false;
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
    const problem = authError(name);
    if (problem) {
      const kind = classifyAuthError(problem);
      return {
        name,
        skip: kind === 'suspended' ? 'suspended' : kind === 'billing' ? 'billing' : kind === 'on_hold' ? 'on-hold' : 'auth-error',
        until: Date.now() + 30 * 60 * 1000,
        leased,
        authError: problem.error,
      };
    }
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
  if (skipped.some(item => ['not-paid', 'unknown', 'auth-error', 'on-hold', 'billing', 'suspended'].includes(item.skip))) {
    logEvent({ event: 'accounts_skipped', skipped: skipped.map(item => `${item.name}:${item.skip}`).join(',') });
  }
  return { available, skipped };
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
    // A 200 here does not prove inference works: billing-past-due (403)
    // subscriptions (and disabled accounts) still get usage data, so keep
    // 'billing' / 'suspended' records.
    clearAuthError(name, { preserveBilling: true });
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

export {
  usageFile, readUsage, usageAge, statusUsage,
  usageApiUpdatedAt, effectiveWindowUsage, usageScore, usageLimited, usageCooldownUntil,
  usageLabel, usageDisplay,
  inspectAccountFast, rankAccountCandidates,
  refreshUsage, refreshStaleUsage,
  finalizeNewAccount, recoverPendingLogin,
};
