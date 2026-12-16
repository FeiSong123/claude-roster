// Account registry, metadata cache, cooldowns, and cross-host leases.
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  accountsFile, accountsInfoFile, fail, logEvent, note, planLabel, prog,
  readJson, root, stateFile, t, withStateLock, writeJsonAtomic,
} from './env.mjs';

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

function emptyState() { return { version: 1, accounts: {} }; }
function readState() {
  const state = readJson(stateFile, null);
  if (!state || typeof state !== 'object' || !state.accounts) return emptyState();
  return state;
}
function writeState(state) { writeJsonAtomic(stateFile, state); }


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


export function accountLabel(name, meta, status) {
  return status?.email || meta?.email || meta?.prefix || name;
}

export {
  configuredAccounts, accounts, profile, accountAlias, emailPrefix, freeAccountName,
  resolveAccount, readAccountsInfo, rememberAccount,
  emptyState, readState, writeState,
  isPidAlive, leaseAlive, acquireLease, heartbeatLease, ownsLease, releaseLease, releaseLeaseSync, setCooldown,
};
