// OAuth credential storage (macOS Keychain & Linux files), token refresh, login FIFO helpers, and curl wrappers.
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, openSync, readdirSync,
  rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  claudeBin, ensureDir, isWin, logDir, note, readJson, usageDir, writeJsonAtomic,
} from './env.mjs';
import { leaseAlive, profile, readState } from './state.mjs';
import { redactProxyUrl, usageProxy } from './config.mjs';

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
// Classify a recorded auth problem ({ error } object or raw string).
//   'suspended' — account / organization disabled, suspended or banned
//   'billing'  — subscription payment past due / org not allowed for OAuth (403)
//   'on_hold'  — account_on_hold
//   'relogin'  — anything else (revoked / missing refresh token, invalid_grant ...)
const SUSPENDED_ERROR_RE = /account_disabled|account_suspended|account_banned|organization_disabled|organization_suspended|account.{0,20}(?:disabled|suspended|banned|terminated)|organization.{0,20}(?:disabled|suspended|banned)|user.{0,20}(?:disabled|suspended|banned)/i;
const BILLING_ERROR_RE = /billing_past_due|billing_error|payment is past due|settings\/billing|oauth_not_allowed_for_organization|oauth_org_not_allowed/i;
function classifyAuthError(problem) {
  if (!problem) return null;
  const text = typeof problem === 'string' ? problem : String(problem.error || '');
  if (!text) return null;
  if (SUSPENDED_ERROR_RE.test(text)) return 'suspended';
  if (BILLING_ERROR_RE.test(text)) return 'billing';
  if (/account_on_hold/i.test(text)) return 'on_hold';
  return 'relogin';
}
// options.preserveBilling (alias: preservePersistent): keep 'billing' and
// 'suspended' records. Anthropic's token and usage endpoints can still answer
// 200 for a 403 billing-past-due or disabled account, so their success must
// not erase the only evidence of the problem.
function clearAuthError(name, options = {}) {
  if (options.preserveBilling === true || options.preservePersistent === true) {
    const kind = classifyAuthError(authError(name));
    if (kind === 'billing' || kind === 'suspended') return;
  }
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
      if (debug) note(`[oauth] ${name}: POST token endpoint proxy=${redactProxyUrl(proxy) || '(none)'}`);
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
        if (data?.error && /^(invalid_grant|invalid_token|unauthorized|account_on_hold|access_denied|oauth_org_not_allowed|oauth_not_allowed_for_organization|billing_error|billing_past_due|account_disabled|account_suspended|account_banned|organization_disabled|organization_suspended)$/i.test(String(data.error))) {
          recordAuthError(name, data.error_description || data.error);
        }
        return null;
      }
      clearAuthError(name, { preserveBilling: true });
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


export {
  OAUTH_CLIENT_ID, OAUTH_TOKEN_URL,
  loginLogFile, loginFifo, loginStateFile, latestLoginState, submitLoginCode, noBrowserBinDir,
  keychainServices, fallbackOAuthFile, legacyFallbackOAuthFile,
  authErrorFile, recordAuthError, clearAuthError, authError, classifyAuthError, SUSPENDED_ERROR_RE,
  readFallbackOAuth, writeFallbackOAuth, newerOAuth,
  readCredentialStores, readCredentialStore, credentialsFor, forgetKeychain, saveOAuth,
  claudeUserAgent, curlExec, curlExecAsync, oauthExpired, refreshOAuth, requestUsage,
};
