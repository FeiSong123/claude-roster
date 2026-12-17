// Hidden `__session-hook` mode: handles in-session `/roster*` UserPromptSubmit commands locally (0 tokens).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { ensureDir, logDir, prog, self, t, writeJsonAtomic } from './env.mjs';
import { accountAlias, configuredAccounts, resolveAccount } from './state.mjs';
import { authError, classifyAuthError, latestLoginState, loginFifo, loginLogFile, loginStateFile, submitLoginCode } from './oauth.mjs';

function runSessionHook() {
  let raw = '';
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    let event = {};
    try { event = JSON.parse(raw || '{}'); } catch { return; }
    const prompt = String(event.prompt || '').trim();
    let parts = null;
    const long = /^\/(?:claude-roster|roster)(?:\s+([\s\S]*))?$/.exec(prompt);
    if (long) {
      parts = (long[1] || '').trim().split(/\s+/).filter(Boolean);
    } else {
      const match = /^\/(?:claude-roster|roster)-(status|limits|usage|dashboard|stats|doctor|fix|switch|accounts|login|proxy)(?:\s+(.*))?$/.exec(prompt);
      if (!match) return;
      parts = [match[1], ...(match[2] || '').trim().split(/\s+/).filter(Boolean)];
    }

    // Claude Code paints a blocked prompt in its warning color. In the
    // interactive CLI, repaint plain text in a neutral base color and let the
    // CLI color usage bars / percentages / status tags themselves.
    const mode = String(process.env.CLAUDE_ROSTER_ROSTER_COLOR || 'gray').toLowerCase();
    const palette = { cyan: '36', blue: '38;5;75', green: '32', gray: '90' };
    const colorOn = process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' &&
      !process.env.NO_COLOR && !!palette[mode];
    const block = reason => {
      const raw = String(reason || '').trim() || '(no output)';
      // Claude Code does not label which hook spoke. Add our own small marker
      // above the body (unless the CLI output already carries its own title).
      const labelText = 'claude-roster';
      const label = colorOn
        ? `\x1b[1;${palette[mode]}m${labelText}\x1b[0m\x1b[${palette[mode]}m`
        : labelText;
      const body = raw.startsWith('claude-roster') || raw.startsWith(prog) ? raw : `${label}\n${raw}`;
      const text = colorOn ? `\x1b[${palette[mode]}m${body}\x1b[0m` : body;
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: text,
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
      }) + '\n');
    };
    const runCli = (args, timeout = 60_000) => {
      const result = spawnSync(process.execPath, [self, ...args], {
        encoding: 'utf8',
        timeout,
        env: {
          ...process.env,
          ...(colorOn
            ? { CLAUDE_ROSTER_COLOR: 'always', CLAUDE_ROSTER_COLOR_BASE: palette[mode] }
            : { CLAUDE_ROSTER_COLOR: '0', NO_COLOR: '1' }),
        },
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      return output || `exit ${result.status ?? 'unknown'}`;
    };

    const bare = parts.length === 0;
    const sub = (parts.shift() || (bare ? 'status' : 'help')).toLowerCase();
    const configDir = process.env.CLAUDE_CONFIG_DIR || '';
    const account = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(configDir)?.[1]) ||
      process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '';

    if (sub === 'help') {
      const help = t(
`claude-roster in-session commands
  /roster status                 account / plan / 5h / 7d / cooldown
  /roster limits                 quota table
  /roster usage                  refresh usage in background; show cached status
  /roster dashboard              one-shot quota dashboard
  /roster stats [days]           token telemetry (default 7 days)
  /roster doctor                 health check
  /roster fix                    doctor --fix (hooks/statusline/trust)
  /roster accounts               account list
  /roster login <account>        re-authenticate an account; returns URL
  /roster login code [acct] <c>  submit the pasted OAuth code
  /roster switch <account>       print the exact /exit + resume command
  /roster proxy                  show local proxy config
Short aliases: /roster-status, /roster-limits, /roster-usage, /roster-dashboard,
               /roster-stats, /roster-doctor, /roster-fix, /roster-login,
               /roster-proxy, /roster-switch <account>`,
`claude-roster 会话内命令
  /roster status                 账号 / 等级 / 5h / 7d / 冷却
  /roster limits                 配额表
  /roster usage                  后台刷新用量，先显示缓存状态
  /roster dashboard              一次性配额看板
  /roster stats [天数]           token 统计（默认 7 天）
  /roster doctor                 健康检查
  /roster fix                    自动修复 hooks/statusline/trust
  /roster accounts               账号列表
  /roster login <账号>           重新登录已有账号，返回 URL（不自动开浏览器）
  /roster login code [账号] <c>  提交手动粘贴的 OAuth code
  /roster switch <账号>          打印 /exit + resume 命令
  /roster proxy                  查看本地代理配置
短别名：/roster-status、/roster-limits、/roster-usage、/roster-dashboard、
        /roster-stats、/roster-doctor、/roster-fix、/roster-login、
        /roster-proxy、/roster-switch <账号>`);
      if (parts.includes('--all')) { block(help); return; }
      block(t(`claude-roster in-session
  /roster              accounts + quota overview
  /roster accounts     all accounts and quota
  /roster switch X     continue this conversation on X
  /roster help --all   advanced commands`, `claude-roster 会话内
  /roster              账号 + 额度概览
  /roster accounts     所有账号和额度
  /roster switch 账号  把当前对话切到该账号
  /roster help --all   高级命令`));
      return;
    }
    if (sub === 'status') { block(runCli(['status', '--brief', '--cached'])); return; }
    if (sub === 'limits') { block(runCli(['limits', '--cached'])); return; }
    if (sub === 'dashboard') { block(runCli(['dashboard', '--once'])); return; }
    if (sub === 'usage') {
      // A full multi-account refresh can exceed Claude Code's hook timeout.
      // Refresh in the background and answer immediately with cached values.
      try {
        const refresh = spawn(process.execPath, [self, 'usage', '--quiet', '--max-age', '300'], {
          detached: true, stdio: 'ignore', env: process.env,
        });
        refresh.unref();
      } catch { /* status below is still useful */ }
      block(t(`Refreshing usage in the background; showing cached values.\n${runCli(['status', '--brief', '--cached'])}`,
        `正在后台刷新用量；先显示缓存值。\n${runCli(['status', '--brief', '--cached'])}`));
      return;
    }
    if (sub === 'stats') {
      const days = /^\d+$/.test(parts[0] || '') ? parts[0] : '7';
      block(runCli(['stats', '--days', days]));
      return;
    }
    if (sub === 'doctor') { block(runCli(['doctor'], 35_000)); return; }
    if (sub === 'fix') { block(runCli(['doctor', '--fix'], 35_000)); return; }
    if (sub === 'accounts') { block(runCli(['accounts', '--cached'])); return; }
    if (sub === 'proxy') { block(runCli(['proxy'])); return; }
    if (sub === 'login') {
      if (parts[0] === 'code') {
        const rest = parts.slice(1);
        let targetName = null;
        let code = '';
        if (rest.length >= 2) {
          const candidate = resolveAccount(rest[0], configuredAccounts());
          if (candidate) { targetName = candidate; code = rest.slice(1).join(''); }
        }
        if (!targetName) {
          const latest = latestLoginState();
          if (latest) { targetName = latest.account; code = rest.join(''); }
        }
        if (!targetName) {
          block(t('No active login. Start one with /roster login <account>.', '没有正在进行的登录。先运行 /roster login <账号>。'));
          return;
        }
        if (!code) {
          block(t('Usage: /roster login code [account] <code>', '用法：/roster login code [账号] <code>'));
          return;
        }
        const result = submitLoginCode(targetName, code);
        block(result.ok
          ? t(`Code submitted for ${accountAlias(targetName)}. Wait a moment, then run /roster status.`, `已提交 ${accountAlias(targetName)} 的授权 code。稍等后运行 /roster status。`)
          : t(`Could not submit code: ${result.error}`, `无法提交 code：${result.error}`));
        return;
      }
      const target = parts[0];
      if (!target) {
        block(t('Usage: /roster login <account>  (or /roster login code [account] <code>). To add a new account, run claude-roster login in a terminal.', '用法：/roster login <账号>（或 /roster login code [账号] <code>）。添加新账号请在终端运行 claude-roster login。'));
        return;
      }
      const name = resolveAccount(target, configuredAccounts());
      if (!name) {
        block(t(`Unknown account: ${target}\nUse /roster accounts to see accounts.`, `未知账号：${target}\n用 /roster accounts 查看账号。`));
        return;
      }
      const labelName = accountAlias(name);
      const logFile = loginLogFile(name);
      const fifo = loginFifo(name);
      let fifoReady = false;
      try {
        ensureDir(logDir);
        rmSync(fifo, { force: true });
        execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
        try { chmodSync(fifo, 0o600); } catch { /* ignore */ }
        writeJsonAtomic(loginStateFile(name), { account: name, fifo, log: logFile, at: Date.now() });
        fifoReady = true;
      } catch { fifoReady = false; }
      try {
        writeFileSync(logFile, '', { mode: 0o600 });
        try { chmodSync(logFile, 0o600); } catch { /* Windows */ }
        const fd = openSync(logFile, 'a');
        const child = spawn(process.execPath, [self, 'login', name], {
          detached: true,
          stdio: ['ignore', fd, fd],
          env: {
            ...process.env,
            CLAUDE_ROSTER_LOGIN_BACKGROUND: '1',
            ...(fifoReady
              ? {
                CLAUDE_ROSTER_LOGIN_FIFO: fifo,
                CLAUDE_ROSTER_LOGIN_STATE: loginStateFile(name),
              }
              : {}),
          },
        });
        child.unref();
        closeSync(fd);
      } catch (error) {
        block(t(`Could not start login for ${labelName}: ${error.message}`, `无法启动 ${labelName} 的登录：${error.message}`));
        return;
      }
      // Poll briefly for the official `claude auth login` to print its URL.
      // The child keeps running after this hook returns; the browser callback
      // writes the new credentials without another model turn.
      const startedWait = Date.now();
      const pollLoginUrl = () => {
        let log = '';
        try { log = readFileSync(logFile, 'utf8'); } catch { /* ignore */ }
        const url = (log.match(/https:\/\/[^\s"'<>]+/g) || [])
          .find(value => value.includes('oauth/authorize')) || '';
        if (!url && Date.now() - startedWait < 4000) {
          setTimeout(pollLoginUrl, 200);
          return;
        }
        const head = t(`Login started for ${labelName}.`, `已开始登录 ${labelName}。`);
        const tail = url
          ? t(
`The browser was not opened for you. Open this URL in the browser/profile you want:
${url}
Then run /roster status or /roster usage.`,
`没有自动打开浏览器。请在你想用的浏览器/账号里打开：
${url}
完成后运行 /roster status 或 /roster usage。`)
          : t(
`The browser was not opened for you. Open the URL printed in the log, then run /roster status or /roster usage.
Log: ${logFile}`,
`没有自动打开浏览器。请打开日志里的 URL，然后运行 /roster status 或 /roster usage。
日志：${logFile}`);
        const codeHint = fifoReady
          ? t(
`If the browser cannot call back, paste the code here:
/roster login code ${labelName} <code>`,
`如果浏览器无法回调，把 code 贴回这里：
/roster login code ${labelName} <code>`)
          : '';
        block(`${head}\n${tail}${codeHint ? `\n${codeHint}` : ''}`);
      };
      setTimeout(pollLoginUrl, 300);
      return;
    }
    if (sub === 'switch') {
      const target = parts[0];
      if (!target) { block(t('Usage: /roster switch <account>', '用法：/roster switch <账号>')); return; }
      const resolved = resolveAccount(target, configuredAccounts());
      if (!resolved) {
        block(t(`Unknown account: ${target}\nUse /roster accounts to see accounts.`, `未知账号：${target}\n用 /roster accounts 查看账号。`));
        return;
      }
      if (resolved === account) { block(t(`Already using ${accountAlias(resolved)}.`, `当前就是 ${accountAlias(resolved)}。`)); return; }
      const displayTarget = accountAlias(resolved);
      const transcript = event.transcript_path || '(current transcript)';
      const problem = authError(resolved);
      let warning = '';
      if (problem) {
        const kind = classifyAuthError(problem);
        warning = '\n\n' + (kind === 'suspended'
          ? t(`Warning: ${displayTarget} appears suspended/disabled (account disabled or banned); switching to it will fail.
Verify the account at https://claude.ai — do not repeatedly retry login. If it is confirmed banned, remove it: claude-roster remove ${displayTarget}.`,
`警告：${displayTarget} 疑似封号/禁用（账号被禁用或封禁），切换过去会失败。
请到 https://claude.ai 确认账号状态，不要反复重试登录；确认被封后可运行 claude-roster remove ${displayTarget} 移除。`)
          : kind === 'billing'
          ? t(`Warning: ${displayTarget} has a past-due payment (403 billing); switching to it will fail.
Settle it at https://claude.ai/settings/billing, then run claude-roster login ${displayTarget}.`,
`警告：${displayTarget} 订阅欠费（403 付款逾期），切换过去会失败。
请到 https://claude.ai/settings/billing 处理后运行 claude-roster login ${displayTarget}。`)
          : kind === 'on_hold'
          ? t(`Warning: ${displayTarget} is currently on hold (subscription expired or restricted); switching to it will likely fail.
Run claude-roster login ${displayTarget} first if you have restored access.`,
`警告：${displayTarget} 当前处于受限状态（订阅到期或受限），切换过去很可能失败。
如已恢复访问，请先运行 claude-roster login ${displayTarget}。`)
          : t(`Warning: ${displayTarget} needs re-login (sign-in expired); switching to it will likely fail.
Run claude-roster login ${displayTarget} first.`,
`警告：${displayTarget} 需要重新登录（登录已失效），切换过去很可能失败。
请先运行 claude-roster login ${displayTarget}。`));
      }
      block(t(
`To switch now:
  1. /exit
  2. ${prog} --account ${displayTarget} --resume ${transcript}

The same conversation continues from the exact transcript.${warning}`,
`现在切到 ${displayTarget}：
  1. /exit
  2. ${prog} --account ${displayTarget} --resume ${transcript}

同一个会话会从准确的 transcript 继续。${warning}`));
      return;
    }
    block(t(`Unknown /roster command: ${sub}\nType /roster help for commands.`, `未知 /roster 命令：${sub}\n输入 /roster help 查看命令。`));
  });
}

export { runSessionHook };
