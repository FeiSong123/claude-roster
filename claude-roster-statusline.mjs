#!/usr/bin/env node
// claude-roster statusline — account prefix + plan + 5h/7d usage.
// Node-only so it works on macOS, Linux, and Windows.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

let data;
try {
  data = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}

const limits = data.rate_limits || {};
let five = limits.five_hour?.used_percentage;
let week = limits.seven_day?.used_percentage;
let fiveReset = limits.five_hour?.resets_at;
let weekReset = limits.seven_day?.resets_at;

// Derive the account from the config directory the session actually runs with;
// an inherited CLAUDE_ROSTER_ACCOUNT_NAME can belong to an outer session.
const configDir = process.env.CLAUDE_CONFIG_DIR || '';
const account = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(configDir)?.[1]) || process.env.CLAUDE_ROSTER_ACCOUNT_NAME;
const rootFromConfigDir = /^(.+)[\\/]accounts[\\/][^\\/]+$/.exec(configDir)?.[1] || '';
const primaryRoot = join(homedir(), '.claude-roster');
const legacyRoot = join(homedir(), '.claude-pool');
const root = process.env.CLAUDE_ROSTER_ROOT || process.env.CLAUDE_POOL_ROOT || rootFromConfigDir ||
  (existsSync(primaryRoot) ? primaryRoot : existsSync(legacyRoot) ? legacyRoot : primaryRoot);
const eventDir = process.env.CLAUDE_ROSTER_EVENT_DIR;

let lang = String(process.env.CLAUDE_ROSTER_LANG || '').toLowerCase();
if (!['zh', 'en'].includes(lang)) {
  const locale = String(process.env.LC_ALL || process.env.LANG || '').toLowerCase();
  lang = locale.startsWith('zh') ? 'zh' : 'en';
}
const text = {
  zh: { usage: '用量 …', signedOut: '未登录' },
  en: { usage: 'usage …', signedOut: 'signed out' },
}[lang];

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const paint = (code, value) => (process.env.NO_COLOR ? String(value) : `\x1b[${code}m${value}\x1b[0m`);

function writePrivate(path, value) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = join(directory, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    writeFileSync(tmp, value, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function resetIn(epoch) {
  const ts = Number(epoch);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const sec = ts - Math.floor(Date.now() / 1000);
  if (sec <= 0) return 'now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d${Math.floor((sec % 86400) / 3600)}h`;
}

function bar(pct, width = 5) {
  const filled = Math.max(0, Math.min(width, Math.round(pct / 100 * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function colorFor(pct) {
  if (pct >= 90) return '1;31';
  if (pct >= 75) return '31';
  if (pct >= 50) return '33';
  return '32';
}

function segment(label, pct, resetAt) {
  if (!isNum(pct)) return null;
  let value = `${label} ${paint(colorFor(pct), bar(pct))} ${Math.round(pct)}%`;
  const remaining = resetIn(resetAt);
  if (remaining) value += ` ${paint('2', `↻${remaining}`)}`;
  return value;
}

const usagePath = account ? join(root, 'usage', `${account}.json`) : null;
const cached = usagePath ? readJson(usagePath, {}) : {};
const accountInfo = account ? readJson(join(root, 'accounts-info.json'), {})?.[account] || {} : {};
const curFive = five;
const curWeek = week;

// A cached window whose reset time has passed is stale: the quota has reset.
function windowExpired(resetAt) {
  const raw = Number(resetAt);
  if (!Number.isFinite(raw) || raw <= 0) return false;
  const ms = raw > 1e12 ? raw : raw * 1000;
  return ms <= Date.now();
}

if (!isNum(five) && isNum(cached.five_hour)) {
  if (windowExpired(cached.five_hour_reset_at)) {
    five = 0;
    fiveReset = null;
  } else {
    five = cached.five_hour;
    fiveReset = cached.five_hour_reset_at;
  }
}
if (!isNum(week) && isNum(cached.seven_day)) {
  if (windowExpired(cached.seven_day_reset_at)) {
    week = 0;
    weekReset = null;
  } else {
    week = cached.seven_day;
    weekReset = cached.seven_day_reset_at;
  }
}

// Only refresh with values Claude Code actually reported. Writing nulls here
// would wipe the last good usage and make a new session look empty.
// Never clobber `api_updated_at` (owned by /api/oauth/usage) so stale
// statusline ticks cannot starve authoritative API refreshes.
if (usagePath && (isNum(curFive) || isNum(curWeek))) {
  const now = Date.now();
  const usage = { ...cached };
  const recentApi = Number(cached.api_updated_at || 0) > 0 && now - Number(cached.api_updated_at) < 60_000;
  let changed = false;
  if (isNum(curFive)) {
    const sameWindow = cached.five_hour_reset_at && fiveReset && Number(cached.five_hour_reset_at) === Number(fiveReset);
    const regressed = recentApi && isNum(cached.five_hour) && sameWindow && curFive < cached.five_hour;
    if (!regressed) {
      if (usage.five_hour !== curFive || usage.five_hour_reset_at !== fiveReset) changed = true;
      usage.five_hour = curFive;
      usage.five_hour_reset_at = fiveReset;
    }
  }
  if (isNum(curWeek)) {
    const sameWindow = cached.seven_day_reset_at && weekReset && Number(cached.seven_day_reset_at) === Number(weekReset);
    const regressed = recentApi && isNum(cached.seven_day) && sameWindow && curWeek < cached.seven_day;
    if (!regressed) {
      if (usage.seven_day !== curWeek || usage.seven_day_reset_at !== weekReset) changed = true;
      usage.seven_day = curWeek;
      usage.seven_day_reset_at = weekReset;
    }
  }
  usage.session_id = data.session_id;
  usage.transcript_path = data.transcript_path;
  usage.statusline_updated_at = now;
  if (changed || !Number(usage.updated_at)) usage.updated_at = now;
  try { writePrivate(usagePath, JSON.stringify(usage)); } catch { /* cache only */ }
}

const segments = [
  segment('5h', five, fiveReset),
  segment('7d', week, weekReset),
].filter(Boolean);

const displayName = accountInfo.prefix || accountInfo.email || account || 'pool';
let plan = accountInfo.planLabel || '';
if (accountInfo.loggedIn === false) {
  plan = plan ? `${plan} · ${text.signedOut}` : text.signedOut;
}
let line = paint('1;36', displayName + (plan ? ` · ${plan}` : ''));
line += paint('2', ' │ ') + (segments.length ? segments.join(paint('2', ' │ ')) : paint('2', text.usage));
process.stdout.write(line + '\n');

let threshold = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
if (!Number.isFinite(threshold)) threshold = 100;
let weekly = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || threshold);
if (!Number.isFinite(weekly)) weekly = threshold;

const crossed = (isNum(curFive) && curFive >= threshold) || (isNum(curWeek) && curWeek >= weekly);
// A background fork inherits the foreground event dir. Its usage belongs to a
// different account, so forwarding it would poison the supervisor's cache for
// whichever account it is currently using.
const isBackground = process.env.CLAUDE_CODE_SESSION_KIND === 'bg' || process.env.CLAUDE_BG_BACKEND === 'daemon';
if (eventDir && crossed && !isBackground) {
  const event = {
    kind: 'usage',
    five_hour: curFive,
    seven_day: curWeek,
    five_hour_reset_at: fiveReset,
    seven_day_reset_at: weekReset,
    session_id: data.session_id,
    transcript_path: data.transcript_path,
    account,
  };
  try {
    mkdirSync(eventDir, { recursive: true, mode: 0o700 });
    const tmp = join(eventDir, `.event-${process.pid}-${Date.now()}.json`);
    writeFileSync(tmp, JSON.stringify(event), { mode: 0o600 });
    renameSync(tmp, join(eventDir, 'event-usage.json'));
  } catch { /* event only */ }
}
