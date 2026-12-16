// Proxy configuration, runtime script mirroring (including src/ modules), PTY observer helpers, and process spawning.
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  claudeBin, configFile, ensureDir, hasWrapper, hook, isWin, note, readJson,
  root, runtimeRoot, self, shQuote, srcDir, statusline, wrapper, writeJsonAtomic,
} from './env.mjs';
import { profile } from './state.mjs';

let runtimeReady = null;
function syncRuntimeFile(src, dst, mode = 0o755) {
  const source = readFileSync(src);
  let same = false;
  try { same = source.equals(readFileSync(dst)); } catch { /* missing */ }
  if (!same) {
    const tmp = `${dst}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
    try {
      copyFileSync(src, tmp);
      chmodSync(tmp, mode);
      renameSync(tmp, dst);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }
}

// Hooks and the statusline run from Claude Code's environment. On servers and
// minimal containers `node` is often not in PATH (the launcher uses an absolute
// path), so a `#!/usr/bin/env node` script silently fails and no events reach
// the supervisor. Mirror the entry scripts plus src/*.mjs under the state root
// and generate tiny /bin/sh wrappers pinning the running Node binary.
export function runtimePaths() {
  if (runtimeReady) return runtimeReady;
  const files = [
    [hook, join(runtimeRoot, basename(hook))],
    [statusline, join(runtimeRoot, basename(statusline))],
    [self, join(runtimeRoot, basename(self))],
  ];
  try {
    ensureDir(runtimeRoot);
    if (existsSync(srcDir)) {
      const runtimeSrc = join(runtimeRoot, 'src');
      ensureDir(runtimeSrc);
      for (const file of readdirSync(srcDir)) {
        if (!file.endsWith('.mjs')) continue;
        syncRuntimeFile(join(srcDir, file), join(runtimeSrc, file), 0o644);
      }
    }
    const resolved = [];
    for (const [src, dst] of files) {
      syncRuntimeFile(src, dst, 0o755);
      if (isWin) { resolved.push(dst); continue; }
      const sh = dst.replace(/\.mjs$/, '.sh');
      const content = `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(dst)} "$@"\n`;
      let current = null;
      try { current = readFileSync(sh, 'utf8'); } catch { /* missing */ }
      if (current !== content) {
        const tmp = `${sh}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
        writeFileSync(tmp, content, { mode: 0o755 });
        chmodSync(tmp, 0o755);
        renameSync(tmp, sh);
      }
      resolved.push(sh);
    }
    runtimeReady = { hook: resolved[0], statusline: resolved[1], self: resolved[2] };
  } catch (error) {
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
// Mask the password in a proxy URL's userinfo for display/logging only.
// Never use the result to configure a proxy: stored config and runtime env
// keep the real URL. URLs without credentials are returned verbatim.
function redactProxyUrl(value) {
  if (value === null || value === undefined) return value;
  const text = String(value);
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/is.exec(text);
  if (!match) return text;
  const [, scheme, authority, tail] = match;
  const at = authority.lastIndexOf('@');
  if (at === -1) return text;
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(':');
  if (colon === -1) return text;
  return `${scheme}${userinfo.slice(0, colon)}:***@${authority.slice(at + 1)}${tail}`;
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
  // An inherited third-party base URL / custom headers would send the official
  // OAuth token to a relay, so strip those too.
  for (const key of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  ]) {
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

export function usageProxy(name = null) {
  return proxyForAccount(name, { forUsage: true }).url;
}

export {
  scriptCommand, hookScript, wrapperProxy,
  readConfig, writeConfig, validProxyUrl, redactProxyUrl, proxyForAccount,
  hasScriptBin, stripAnsi, detectPtyLimitDialog, spawnAccount,
};
