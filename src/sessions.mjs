// Cross-account session hard-linking, transcript inspection, last-session pointers, and tmux pane discovery.
import { execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { lastSessionDir, lastSessionFile, readJson, root, writeJsonAtomic } from './env.mjs';
import { accountAlias, configuredAccounts, profile } from './state.mjs';

function projectHash(cwd) { return cwd.replace(/[^A-Za-z0-9]/g, '-'); }
function configRoots() {
  const roots = [];
  const official = join(homedir(), '.claude-official');
  if (existsSync(official)) roots.push({ label: 'official', dir: official });
  const def = join(homedir(), '.claude');
  if (existsSync(def)) roots.push({ label: 'default', dir: def });
  for (const name of configuredAccounts()) {
    const dir = profile(name);
    if (existsSync(dir)) roots.push({ label: accountAlias(name), name, dir });
  }
  return roots;
}

// Claude Code's /resume only lists <config>/projects/<cwd>/*.jsonl, so with one
// config dir per account it silently hides every session created under another
// account. Mirror each known session into the launching account's project dir
// as a hard link: the picker sees one complete list, resuming through any link
// appends to the same inode, and memory/ stays per account. Link, don't copy —
// transcripts run to hundreds of MB.
const sessionOriginsFile = join(root, 'session-origins.json');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readSessionOrigins() {
  const data = readJson(sessionOriginsFile, null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}
function rememberSessionOrigin(origins, sessionId, account) {
  if (!sessionId || !account || origins[sessionId]) return false;
  origins[sessionId] = account;
  return true;
}
function sessionSourceRoots(name) {
  const roots = [];
  const official = join(homedir(), '.claude-official');
  if (existsSync(official)) roots.push({ label: 'official', dir: official });
  for (const other of configuredAccounts()) {
    if (other === name) continue;
    const dir = profile(other);
    if (existsSync(dir)) roots.push({ label: other, dir });
  }
  return roots;
}
// Hard links cannot cross filesystems; fall back to a copy in that rare case.
function mirrorFile(source, target) {
  try { linkSync(source, target); return true; }
  catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') return false;
    try { copyFileSync(source, target); chmodSync(target, 0o600); return true; }
    catch { return false; }
  }
}
function mirrorTree(source, target) {
  let created = 0;
  let entries;
  try { entries = readdirSync(source, { withFileTypes: true }); } catch { return created; }
  try { mkdirSync(target, { recursive: true, mode: 0o700 }); } catch { return created; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) { created += mirrorTree(from, to); continue; }
    if (!entry.isFile()) continue;
    if (existsSync(to)) continue;
    if (mirrorFile(from, to)) created++;
  }
  return created;
}
function linkSessionsInto(name, options = {}) {
  if (process.env.CLAUDE_ROSTER_SHARED_SESSIONS === '0') return 0;
  const targetProjects = join(profile(name), 'projects');
  const origins = readSessionOrigins();
  let originsChanged = false;
  let created = 0;
  const filterSlugs = Array.isArray(options.projectSlugs) && options.projectSlugs.length
    ? [...new Set(options.projectSlugs.filter(Boolean))]
    : null;
  for (const source of sessionSourceRoots(name)) {
    const projects = join(source.dir, 'projects');
    let slugs;
    if (filterSlugs) {
      slugs = filterSlugs.filter(slug => existsSync(join(projects, slug)));
    } else {
      try { slugs = readdirSync(projects); } catch { continue; }
    }
    for (const slug of slugs) {
      const from = join(projects, slug);
      let st;
      try { st = statSync(from); } catch { continue; }
      if (!st.isDirectory()) continue;
      // memory/ carries per-account auto-memory; do not merge it.
      try {
        for (const entry of readdirSync(from, { withFileTypes: true })) {
          if (entry.name === 'memory' || entry.name.startsWith('.')) continue;
          const src = join(from, entry.name);
          const dstDir = join(targetProjects, slug);
          const dst = join(dstDir, entry.name);
          if (existsSync(dst)) continue;
          if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            try { mkdirSync(dstDir, { recursive: true, mode: 0o700 }); } catch { continue; }
            if (mirrorFile(src, dst)) {
              created++;
              if (rememberSessionOrigin(origins, basename(entry.name, '.jsonl'), source.label)) originsChanged = true;
            }
          } else if (entry.isDirectory() && SESSION_ID_RE.test(entry.name)) {
            created += mirrorTree(src, dst);
          }
        }
      } catch { /* unreadable project dir */ }
    }
  }
  if (originsChanged) { try { writeJsonAtomic(sessionOriginsFile, origins); } catch { /* non-critical */ } }
  return created;
}
function readHead(path, bytes = 128 * 1024) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally { closeSync(fd); }
}
function firstUserText(path) {
  const text = readHead(path);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'user' || entry?.message?.role !== 'user') continue;
    const content = entry.message.content;
    let value = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '';
    value = value.replace(/\s+/g, ' ').trim();
    if (value && !value.startsWith('<') && !value.startsWith('Caveat:')) return value.slice(0, 90);
  }
  return '';
}
function readTail(path, bytes = 256 * 1024) {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try { readSync(fd, buffer, 0, length, start); } finally { closeSync(fd); }
    return buffer.toString('utf8');
  } catch { return ''; }
}
function lastAssistantText(path) {
  const lines = readTail(path).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'assistant' || entry?.message?.role !== 'assistant') continue;
    const content = entry.message.content;
    const value = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : '';
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned.slice(-120);
  }
  return '';
}
function sessionCwd(path) {
  const text = readHead(path, 64 * 1024);
  for (const line of text.split('\n')) {
    try { const entry = JSON.parse(line); if (entry?.cwd) return entry.cwd; } catch { /* next */ }
  }
  return null;
}
function listJsonlFiles(dir, cutoff = 0) {
  const out = [];
  const walk = current => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      try {
        const st = statSync(path);
        if (st.mtimeMs >= cutoff) out.push({ path, mtime: st.mtimeMs, size: st.size });
      } catch { /* races and unreadable files are non-fatal */ }
    }
  };
  walk(dir);
  return out;
}

function listSessions(cwd, limit = 10) {
  const hash = projectHash(cwd);
  const origins = readSessionOrigins();
  const sessions = [];
  const seen = new Set();
  for (const base of configRoots()) {
    const dir = join(base.dir, 'projects', hash);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
      const path = join(dir, file);
      let st;
      try { st = statSync(path); } catch { continue; }
      // Session links mirror the same inode into every account; list it once.
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sessionId = basename(file, '.jsonl');
      const origin = origins[sessionId];
      // Prefer the owning config dir's path over whichever account's mirrored
      // link happened to be scanned first.
      const originDir = origin === 'official' ? join(homedir(), '.claude-official')
        : origin && origin !== 'default' ? profile(origin) : null;
      const preferredPath = originDir ? join(originDir, 'projects', hash, file) : null;
      const shownPath = preferredPath && existsSync(preferredPath) ? preferredPath : path;
      sessions.push({
        account: origin || base.name || base.label,
        accountLabel: origin ? (origin === 'official' ? 'official' : accountAlias(origin)) : base.label,
        session_id: sessionId,
        path: shownPath,
        mtime: st.mtimeMs,
        size: st.size,
        summary: firstUserText(path),
      });
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return { hash, total: sessions.length, sessions: limit > 0 ? sessions.slice(0, limit) : sessions };
}
function findSessionById(id) {
  const matches = [];
  const seen = new Set();
  for (const base of configRoots()) {
    const projects = join(base.dir, 'projects');
    if (!existsSync(projects)) continue;
    for (const project of readdirSync(projects)) {
      const path = join(projects, project, `${id}.jsonl`);
      let st;
      try { st = statSync(path); } catch { continue; }
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ account: base.label, path });
    }
  }
  return matches;
}
function readLastSession(account = null) {
  if (account) {
    const perAccount = readJson(join(lastSessionDir, `${account}.json`), null);
    if (perAccount) return perAccount;
    const global = readJson(lastSessionFile, null);
    return global?.account === account ? global : null;
  }
  return readJson(lastSessionFile, null);
}
function recordLastSession(account, event) {
  if (!account || !event?.transcript_path || !event?.session_id) return;
  const record = {
    account,
    session_id: event.session_id,
    transcript_path: event.transcript_path,
    cwd: event.cwd || process.cwd(),
    updated_at: Date.now(),
    pid: process.pid,
  };
  try {
    writeJsonAtomic(join(lastSessionDir, `${account}.json`), record);
    writeJsonAtomic(lastSessionFile, record);
  } catch { /* non-critical */ }
  try {
    const origins = readSessionOrigins();
    if (rememberSessionOrigin(origins, event.session_id, account)) writeJsonAtomic(sessionOriginsFile, origins);
  } catch { /* non-critical */ }
}
// Read only the tail of a transcript (they can be hundreds of MB) to see what
// the last user message was. Used to avoid appending the same auto-continue
// note on every failover.
function lastUserText(path) {
  let fd = null;
  try {
    const size = statSync(path).size;
    const bytes = Math.min(size, 512 * 1024);
    if (!bytes) return '';
    const buf = Buffer.alloc(bytes);
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, bytes, size - bytes);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== 'user') continue;
      const content = entry.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(part => part?.type === 'text' || typeof part?.text === 'string').map(part => part?.text || '').join(' ')
          : '';
      const trimmed = String(text).trim();
      // Tool results are recorded as `type: 'user'` with no text blocks; keep
      // scanning backward for the actual last human message.
      if (!trimmed) continue;
      return trimmed;
    }
  } catch { /* fall through */ }
  finally { if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } } }
  return '';
}

// ---------------------------------------------------------------- tmux panes

function execSafe(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch { return null; }
}
function tmuxBin() {
  if (process.env.CLAUDE_ROSTER_TMUX_BIN) return process.env.CLAUDE_ROSTER_TMUX_BIN;
  const local = join(homedir(), 'bin', 'tmux');
  return existsSync(local) ? local : 'tmux';
}
let tmuxSocketArgs = null;
function tmuxArgs() {
  if (tmuxSocketArgs) return tmuxSocketArgs;
  const candidates = [];
  if (process.env.CLAUDE_ROSTER_TMUX_SOCKET) candidates.push(['-L', process.env.CLAUDE_ROSTER_TMUX_SOCKET]);
  candidates.push([]);
  candidates.push(['-L', 'main']);
  candidates.push(['-L', 'default']);
  for (const args of candidates) {
    const probe = execSafe(tmuxBin(), [...args, 'list-panes', '-a', '-F', '#{pane_id}']);
    if (probe !== null) { tmuxSocketArgs = args; return args; }
  }
  tmuxSocketArgs = [];
  return [];
}
function processTable() {
  const out = execSafe('ps', ['-axo', 'pid=,ppid=,command=']);
  if (!out) return new Map();
  const table = new Map();
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    table.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] });
  }
  return table;
}
function descendants(table, rootPid) {
  const result = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    for (const [childPid, info] of table) {
      if (info.ppid === pid) { result.push(childPid); stack.push(childPid); }
    }
  }
  return result;
}
function isClaudeCommand(command) {
  if (!command) return false;
  if (command.includes('claude-roster') || command.includes('claude-pool') || command.includes('claude-official.sh')) return false;
  if (command.includes('bg-pty-host') || command.includes('--bg-spare') || command.includes('daemon run')) return false;
  if (command.includes('--session-id')) return false;
  return /(^|\/)(claude|claude\.exe)(\s|$)/.test(command);
}
function claudeConfigDir(pid) {
  try {
    if (process.platform === 'darwin') {
      const out = execSafe('ps', ['eww', '-p', String(pid)]) || '';
      const match = out.match(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/);
      return match ? match[1] : null;
    }
    const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
    const entry = env.split('\0').find(item => item.startsWith('CLAUDE_CONFIG_DIR='));
    return entry ? entry.slice('CLAUDE_CONFIG_DIR='.length) : null;
  } catch { return null; }
}
function configLabel(configDir) {
  if (!configDir) return 'unknown';
  if (configDir === join(homedir(), '.claude-official')) return 'official';
  if (configDir === join(homedir(), '.claude')) return 'default';
  const accountsRoot = join(root, 'accounts') + '/';
  if (configDir.startsWith(accountsRoot)) return accountAlias(configDir.slice(accountsRoot.length).split('/')[0]);
  return basename(configDir);
}
function sessionsFor(configDir, cwd, limit = 3) {
  const dir = join(configDir, 'projects', projectHash(cwd));
  if (!existsSync(dir)) return [];
  const sessions = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    const path = join(dir, file);
    let st;
    try { st = statSync(path); } catch { continue; }
    sessions.push({
      session_id: basename(file, '.jsonl'),
      path,
      mtime: st.mtimeMs,
      size: st.size,
      summary: firstUserText(path),
      last: lastAssistantText(path),
    });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions.slice(0, limit);
}
function listTmuxPanes() {
  const out = execSafe(tmuxBin(), [...tmuxArgs(), 'list-panes', '-a', '-F',
    '#{session_name}:#{window_index}.#{pane_index}:::#{pane_pid}:::#{pane_current_command}:::#{pane_current_path}:::#{pane_title}']);
  if (!out) return null;
  const table = processTable();
  const panes = [];
  for (const line of out.split('\n')) {
    const parts = line.split(':::');
    if (parts.length < 4) continue;
    const [pane, panePidRaw, currentCommand, cwd, title] = parts;
    const panePid = Number(panePidRaw);
    const pids = [panePid, ...descendants(table, panePid)];
    const claudePids = pids.filter(pid => isClaudeCommand(table.get(pid)?.command));
    const captured = claudePids.length
      ? (execSafe(tmuxBin(), [...tmuxArgs(), 'capture-pane', '-p', '-t', pane, '-S', '-80']) || '').replace(/\s+/g, ' ')
      : '';
    panes.push({ pane, panePid, currentCommand, cwd, title: title || '', claudePids, captured });
  }
  return panes;
}

export {
  projectHash, configRoots, sessionOriginsFile, SESSION_ID_RE,
  readSessionOrigins, rememberSessionOrigin, sessionSourceRoots,
  mirrorFile, mirrorTree, linkSessionsInto,
  readHead, firstUserText, readTail, lastAssistantText, sessionCwd,
  listJsonlFiles, listSessions, findSessionById,
  readLastSession, recordLastSession, lastUserText,
  execSafe, tmuxBin, tmuxArgs, processTable, descendants,
  isClaudeCommand, claudeConfigDir, configLabel, sessionsFor, listTmuxPanes,
};
