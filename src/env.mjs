// Core paths, environment normalization, atomic JSON I/O, locking, logging, and terminal formatting.
import { execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Pre-rename shells and scripts may still export CLAUDE_POOL_*; mirror those
// onto the current CLAUDE_ROSTER_* names before anything reads the environment.
for (const key of Object.keys(process.env)) {
  if (!key.startsWith('CLAUDE_POOL_')) continue;
  const alias = `CLAUDE_ROSTER_${key.slice('CLAUDE_POOL_'.length)}`;
  if (process.env[alias] === undefined) process.env[alias] = process.env[key];
}

export const here = dirname(dirname(fileURLToPath(import.meta.url)));
export const self = join(here, 'claude-roster.mjs');
export const srcDir = join(here, 'src');

// Existing installs keep their data under ~/.claude-pool until it is migrated;
// new installs use ~/.claude-roster. Never mix the two.
const homeRoot = (() => {
  const current = join(homedir(), '.claude-roster');
  const legacy = join(homedir(), '.claude-pool');
  return existsSync(current) || !existsSync(legacy) ? current : legacy;
})();
export const root = resolve(process.env.CLAUDE_ROSTER_ROOT || homeRoot);
const defaultWrapper = join(here, 'claude-official.sh');
export const wrapper = process.env.CLAUDE_ROSTER_WRAPPER
  ? resolve(process.env.CLAUDE_ROSTER_WRAPPER)
  : (existsSync(defaultWrapper) ? defaultWrapper : null);
export const hasWrapper = !!wrapper && existsSync(wrapper);
export const isWin = process.platform === 'win32';
export const claudeBin = process.env.CLAUDE_ROSTER_CLAUDE_BIN || (isWin ? 'claude.cmd' : 'claude');
export const hook = join(here, 'claude-roster-hook.mjs');
export const statusline = join(here, 'claude-roster-statusline.mjs');
export const legacyHooks = new Set([
  join(here, 'claude-pool-hook.mjs'),
  join(here, 'claude-pool-hook.sh'),
  join(here, 'claude-roster-hook.sh'),
]);
export const legacyHookPattern = /[\\/]claude-(?:pool|roster)-hook\.(?:mjs|sh)$/;
export const legacyStatusline = join(here, 'claude-pool-statusline.py');
export const runtimeRoot = join(root, 'runtime');

export const accountsFile = join(root, 'accounts.json');
export const configFile = join(root, 'config.json');
export const stateFile = join(root, 'state.json');
export const stateLock = join(root, '.state.lock');
export const lastSessionFile = join(root, 'last-session.json');
export const accountsInfoFile = join(root, 'accounts-info.json');
export const lastSessionDir = join(root, 'last-session');
export const usageDir = join(root, 'usage');
export const logDir = join(root, 'logs');
export const logFile = join(logDir, 'pool.log');
export const prog = 'claude-roster';

export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export const VERSION = '0.4.0';

export function toolVersion() {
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
  return VERSION;
}

export const lang = (() => {
  const explicit = String(process.env.CLAUDE_ROSTER_LANG || '').toLowerCase();
  if (explicit.startsWith('zh')) return 'zh';
  if (explicit.startsWith('en')) return 'en';
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
  return String(locale).toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
export const t = (en, zh) => lang === 'zh' ? zh : en;

export function fail(message) { console.error(`${prog}: ${message}`); process.exit(1); }
export function note(message) { console.error(`${prog}: ${message}`); }
export function ensureDir(path, mode = 0o700) { mkdirSync(path, { recursive: true, mode }); }
export function ensureLauncher() {
  if (hasWrapper) return;
  try { execFileSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 10000, shell: isWin }); }
  catch { fail(t(`Cannot find Claude Code: ${claudeBin} (set CLAUDE_ROSTER_CLAUDE_BIN to override)`, `找不到 Claude Code: ${claudeBin}（可用 CLAUDE_ROSTER_CLAUDE_BIN 指定）`)); }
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


export function isFiniteNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
export function validEpoch(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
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

export {
  writePrivate, readJson, readJsonStrict, writeJsonAtomic,
  humanSize, isoTime, planLabel, logEvent,
  withFileLock, withStateLock, withProfileLockSync,
  paint, usageBar, colorBar, usageColor, resetLabel,
};
