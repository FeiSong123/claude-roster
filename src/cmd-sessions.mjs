// Session commands: session install|remove, stats, sync, sessions, panes, adopt, prepare.
import { chmodSync, copyFileSync, cpSync, createReadStream, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface as createReadline } from 'node:readline';
import { ensureDir, fail, humanSize, isoTime, note, prog, t } from './env.mjs';
import { accountAlias, accounts, configuredAccounts, profile, resolveAccount } from './state.mjs';
import { installSessionHook, prepareAccount, removeSessionHook } from './hooks.mjs';
import {
  claudeConfigDir, configLabel, findSessionById, linkSessionsInto, listJsonlFiles,
  listSessions, listTmuxPanes, projectHash, readSessionOrigins, sessionCwd, sessionsFor,
} from './sessions.mjs';

export function cmdSession() {
  const action = (process.argv[3] || 'help').toLowerCase();
  const configFlag = process.argv.indexOf('--config');
  const dir = resolve(configFlag !== -1 && process.argv[configFlag + 1]
    ? process.argv[configFlag + 1]
    : (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')));
  if (action === 'install') {
    installSessionHook(dir);
    console.log(t(`/roster commands installed in ${dir}`, `/roster 命令已安装到 ${dir}`));
    console.log(t('Restart any session that was already running to load them.', '已经开着的会话需要重启一次才会加载。'));
  } else if (action === 'remove') {
    removeSessionHook(dir);
    console.log(t(`/roster commands removed from ${dir}`, `已从 ${dir} 移除 /roster 命令`));
  } else {
    console.log(t(`Usage: ${prog} session install|remove [--config <claude config dir>]
  default target: $CLAUDE_CONFIG_DIR or ~/.claude

This makes /roster* available in any Claude Code session that uses that config,
not only in accounts launched by ${prog}.`, `用法：${prog} session install|remove [--config <Claude 配置目录>]
  默认目标：$CLAUDE_CONFIG_DIR 或 ~/.claude

安装后，使用该配置的任意 Claude Code 会话都能用 /roster*，
不再局限于 ${prog} 启动的账号会话。`));
  }
}

export async function cmdStats() {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const quiet = args.includes('--quiet');
  const daysFlag = args.indexOf('--days');
  const days = Math.max(1, Math.min(365, Number(daysFlag !== -1 ? args[daysFlag + 1] : 7) || 7));
  const accountFlag = args.indexOf('--account');
  const onlyRequested = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const all = accounts();
  const only = onlyRequested && !['official', 'default'].includes(onlyRequested)
    ? resolveAccount(onlyRequested, all)
    : onlyRequested;
  if (onlyRequested && !only) fail(t(`Unknown account or config scope: ${onlyRequested}`, `未知账号或配置目录: ${onlyRequested}`));
  const cutoff = Date.now() - days * 86400 * 1000;
  const humanTokens = value => {
    const n = Number(value) || 0;
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(n);
  };
  const scopes = [];
  const addScope = (name, dir, label = name) => { if (dir && !scopes.some(scope => scope.dir === dir)) scopes.push({ name, label, dir }); };
  for (const name of all) addScope(name, profile(name), accountAlias(name));
  addScope('official', join(homedir(), '.claude-official'));
  addScope('default', join(homedir(), '.claude'));
  const chosen = only ? scopes.filter(scope => scope.name === only) : scopes;
  if (only && !chosen.length) fail(t(`Unknown account or config scope: ${onlyRequested}`, `未知账号或配置目录: ${onlyRequested}`));

  // Adopted sessions exist in both the pool account and the pre-pool official
  // config. Deduplicate by session filename, keeping the newest copy. Session
  // links are hard links mirrored into every account, so attribute a file to
  // the account that created it (origins index) rather than to whichever
  // account's directory happens to be scanned first.
  const origins = readSessionOrigins();
  const unique = new Map();
  for (const scope of chosen) {
    for (const file of listJsonlFiles(join(scope.dir, 'projects'), cutoff)) {
      const key = basename(file.path);
      const sessionId = basename(file.path, '.jsonl');
      const origin = origins[sessionId];
      if (only && origin && origin !== only) continue;
      const previous = unique.get(key);
      if (!previous || file.mtime > previous.mtime) unique.set(key, { ...file, scope: origin || scope.name });
    }
  }
  const byScope = new Map();
  for (const file of unique.values()) {
    if (!byScope.has(file.scope)) byScope.set(file.scope, []);
    byScope.get(file.scope).push(file);
  }

  const rows = [];
  for (const scope of chosen) {
    const files = byScope.get(scope.name) || [];
    if (!files.length && !all.includes(scope.name)) continue;
    if (!quiet && process.stderr.isTTY) note(t(`Counting ${scope.label}…`, `统计 ${scope.label}…`));
    const totals = { files: files.length, messages: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
    const models = new Map();
    for (const file of files) {
      await new Promise(resolve => {
        const input = createReadStream(file.path, { encoding: 'utf8' });
        const rl = createReadline({ input, crlfDelay: Infinity });
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        rl.on('line', line => {
          if (!line.includes('"usage"')) return;
          let entry;
          try { entry = JSON.parse(line); } catch { return; }
          const usage = entry?.message?.usage || entry?.usage;
          if (!usage) return;
          const model = entry?.message?.model || entry?.model || 'unknown';
          const current = models.get(model) || { messages: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
          const add = (totalKey, usageKey) => {
            const value = Number(usage[usageKey]);
            if (!Number.isFinite(value)) return;
            totals[totalKey] += value;
            current[totalKey] += value;
          };
          add('input', 'input_tokens');
          add('output', 'output_tokens');
          add('cache_read', 'cache_read_input_tokens');
          add('cache_write', 'cache_creation_input_tokens');
          totals.messages++;
          current.messages++;
          models.set(model, current);
        });
        rl.on('close', finish);
        rl.on('error', finish);
        input.on('error', finish);
      });
    }
    rows.push({ name: scope.name, label: scope.label, ...totals, models: Object.fromEntries(models) });
  }
  if (json) {
    console.log(JSON.stringify({ days, cutoff, accounts: rows }, null, 2));
  } else {
    console.log(t(`Token usage for the last ${days} days (by config scope, cache included)\n`, `最近 ${days} 天 token 用量（按配置目录，含缓存 token）\n`));
    const scopeWidth = Math.max(9, ...rows.map(row => String(row.label || row.name).length));
    console.log(`${'scope'.padEnd(scopeWidth)} files  msgs     input     output    cache rd   cache wr   total`);
    for (const row of rows) {
      const total = row.input + row.output + row.cache_read + row.cache_write;
      const label = String(row.label || row.name).slice(0, scopeWidth);
      console.log(
        `${label.padEnd(scopeWidth)} ${String(row.files).padStart(5)} ${String(row.messages).padStart(6)} ` +
        `${humanTokens(row.input).padStart(9)} ${humanTokens(row.output).padStart(9)} ` +
        `${humanTokens(row.cache_read).padStart(9)} ${humanTokens(row.cache_write).padStart(9)} ` +
        `${humanTokens(total).padStart(9)}`
      );
    }
    const total = rows.reduce((sum, row) => sum + row.input + row.output + row.cache_read + row.cache_write, 0);
    console.log(t(`\nTotal ${humanTokens(total)} tokens · counts assistant messages with a usage block`, `\n合计 ${humanTokens(total)} tokens · 只统计带 usage 的 assistant 消息`));
  }
}

export function cmdSync() {
  // Refresh the hard-link view used by the native /resume picker. Runs
  // automatically before every launch; exposed for already-open sessions.
  const args = process.argv.slice(3);
  const accountFlag = args.indexOf('--account');
  const requested = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const names = accounts();
  const targets = requested ? [resolveAccount(requested, names)] : names;
  if (requested && !targets[0]) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  if (!targets.length) fail(t('No accounts yet.', '还没有账号。'));
  for (const name of targets) {
    const added = linkSessionsInto(name);
    console.log(t(`${accountAlias(name)}: ${added} session link${added === 1 ? '' : 's'} added`,
      `${accountAlias(name)}: 新增 ${added} 个会话链接`));
  }
}

export function cmdSessions() {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const all = args.includes('--all');
  const cwdFlag = args.indexOf('--cwd');
  const cwd = cwdFlag !== -1 && args[cwdFlag + 1] ? resolve(args[cwdFlag + 1]) : process.cwd();
  let limit = all ? 0 : 10;
  const nFlag = args.indexOf('-n');
  if (nFlag !== -1 && Number(args[nFlag + 1]) > 0) limit = Number(args[nFlag + 1]);
  const result = listSessions(cwd, limit);
  if (json) {
    console.log(JSON.stringify({ cwd, hash: result.hash, total: result.total, sessions: result.sessions }, null, 2));
  } else {
    console.log(t(`Project: ${cwd}`, `项目: ${cwd}`));
    console.log(t(`Directory: projects/${result.hash} (${result.total} sessions${limit && result.total > limit ? `, showing latest ${limit}` : ''})\n`, `目录: projects/${result.hash}（共 ${result.total} 个会话${limit && result.total > limit ? `，显示最近 ${limit} 个` : ''}）\n`));
    if (!result.sessions.length) {
      console.log(t('No sessions found.', '没有找到会话。'));
    }
    for (const s of result.sessions) {
      console.log(`${isoTime(s.mtime)}  ${String(s.accountLabel || s.account).padEnd(16)}  ${s.session_id}  ${humanSize(s.size)}`);
      console.log(`  ${s.summary || t('(no summary)', '(无摘要)')}`);
      console.log(`  ${s.path}\n`);
    }
  }
}

export function cmdPanes() {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const all = args.includes('--all');
  const panes = listTmuxPanes();
  if (panes === null) fail(t('tmux is not running (or this user cannot reach the tmux server)', 'tmux 没有运行（或当前用户连不上 tmux server）'));
  const scopeCwd = all ? null : resolve(process.cwd());
  const rosterDirs = new Set(configuredAccounts().map(name => resolve(profile(name))));
  const result = [];
  for (const pane of panes) {
    const paneCwd = resolve(pane.cwd || process.cwd());
    if (scopeCwd && paneCwd !== scopeCwd && !paneCwd.startsWith(scopeCwd + sep)) continue;
    const rows = [];
    for (const pid of pane.claudePids) {
      const configDir = claudeConfigDir(pid) || join(homedir(), '.claude-official');
      if (!all && !rosterDirs.has(resolve(configDir))) continue;
      rows.push({
        pid,
        config: configLabel(configDir),
        configDir,
        sessions: sessionsFor(configDir, pane.cwd, 3),
      });
    }
    if (rows.length || all) result.push({ ...pane, rows });
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (!result.length) {
      console.log(all
        ? t('No tmux pane is running Claude.', '没有找到正在运行 Claude 的 tmux pane。')
        : t(`No roster pane in this project. Use ${prog} panes --all to scan all tmux panes.`, `当前项目没有 roster 的 tmux pane。用 ${prog} panes --all 扫描全部。`));
    }
    for (const pane of result) {
      console.log(`tmux ${pane.pane}  title ${pane.title || '-'}  cwd ${pane.cwd}`);
      if (!pane.rows.length) { console.log(t('  (no claude process)\n', '  (没有 claude 进程)\n')); continue; }
      for (const row of pane.rows) {
        console.log(`  pid ${row.pid}  config ${row.config} (${row.configDir})`);
        if (!row.sessions.length) { console.log(t('  No session files for this project\n', '  没有找到该项目的会话文件\n')); continue; }
        row.sessions.forEach((s, i) => {
          const visible = [String(s.last || '').replace(/\s+/g, ' ').slice(-40),
                           String(s.last || '').replace(/\s+/g, ' ').slice(0, 40)]
            .filter(text => text.length >= 8)
            .some(text => pane.captured.includes(text));
          console.log(`  ${i + 1}. ${isoTime(s.mtime)}  ${humanSize(s.size)}  ${s.session_id}${visible ? t('  ← visible on screen', '  ← 当前屏幕可见') : ''}`);
          console.log(`     first: ${s.summary || t('(no summary)', '(无摘要)')}`);
          console.log(`     last:  ${s.last || t('(none)', '(无)')}`);
          console.log(`     ${s.path}`);
        });
        const newest = row.sessions[0];
        console.log(t('  Resume: /exit in this pane, then run:', '  接续: 在这个 pane 里 /exit，然后运行:'));
        console.log(`    ${prog} --resume ${newest.path}\n`);
      }
    }
  }
}

export function cmdAdopt() {
  const args = process.argv.slice(3);
  const accountFlag = args.indexOf('--account');
  let targetAccount = accountFlag !== -1 ? args[accountFlag + 1] : null;
  const sourceArg = args.find((arg, i) => arg !== '--account' && (accountFlag === -1 || i !== accountFlag + 1));
  if (!sourceArg) fail(t(`Usage: ${prog} adopt <session-id|jsonl path> [--account <account>]`, `用法: ${prog} adopt <session-id|jsonl路径> [--account <账号>]`));
  let source;
  if (sourceArg.endsWith('.jsonl') && existsSync(sourceArg)) {
    source = resolve(sourceArg);
  } else {
    const matches = findSessionById(sourceArg);
    if (!matches.length) fail(t(`Session not found: ${sourceArg}`, `找不到会话: ${sourceArg}`));
    if (matches.length > 1) {
      fail(t(`Session ${sourceArg} exists in multiple accounts; pass an absolute path:\n${matches.map(m => `  ${m.path}`).join('\n')}`, `会话 ${sourceArg} 同时存在于多个账号，请传绝对路径:\n${matches.map(m => `  ${m.path}`).join('\n')}`));
    }
    source = matches[0].path;
  }
  const names = accounts();
  if (targetAccount) {
    const requested = targetAccount;
    targetAccount = resolveAccount(requested, names);
    if (!targetAccount) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  }
  targetAccount ||= names[0];
  const cwd = sessionCwd(source) || process.cwd();
  const targetDir = join(profile(targetAccount), 'projects', projectHash(cwd));
  ensureDir(targetDir);
  const target = join(targetDir, basename(source));
  if (existsSync(target)) fail(t(`Target already exists: ${target}`, `目标已存在: ${target}`));
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  const subagents = join(dirname(source), basename(source, '.jsonl'));
  if (existsSync(subagents)) cpSync(subagents, join(targetDir, basename(subagents)), { recursive: true });
  console.log(t(`Imported into ${accountAlias(targetAccount)}: ${target}`, `已导入到 ${accountAlias(targetAccount)}: ${target}`));
  console.log(t(`Resume: ${prog} --account ${accountAlias(targetAccount)} --resume ${basename(source, '.jsonl')}`, `恢复: ${prog} --account ${accountAlias(targetAccount)} --resume ${basename(source, '.jsonl')}`));
}

export function cmdPrepare() {
  const cwd = process.argv[3] ? resolve(process.argv[3]) : process.cwd();
  const names = accounts();
  for (const name of names) prepareAccount(name, cwd, null, names, true);
  console.log(t(`Prepared onboarding / trust / bypass for ${names.length} accounts in ${cwd}`, `已为 ${names.length} 个账号预置 ${cwd} 的 onboarding / trust / bypass 状态`));
}
