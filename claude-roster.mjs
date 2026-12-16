#!/usr/bin/env node
// claude-roster — multi-account supervisor for Claude Code official subscriptions.
//
// Claude Code owns every OAuth login. This tool keeps one CLAUDE_CONFIG_DIR per
// account, picks a usable account, and fails over at turn boundaries by resuming
// the exact transcript path reported by Claude Code's hooks.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { prog, self, t, toolVersion } from './src/env.mjs';
import { configuredAccounts } from './src/state.mjs';
import { runSessionHook } from './src/session-hook.mjs';
import { runSupervisor } from './src/supervisor.mjs';
import { cmdCompletion, showMainHelp, showSubcommandHelp } from './src/help.mjs';
import {
  cmdAccounts, cmdAccountsBrief, cmdDashboard, cmdLogin, cmdRemove,
  cmdRename, cmdStatus, cmdUsage,
} from './src/cmd-accounts.mjs';
import {
  cmdAdopt, cmdPanes, cmdPrepare, cmdSession, cmdSessions, cmdStats, cmdSync,
} from './src/cmd-sessions.mjs';
import { cmdDoctor, cmdLog, cmdProxy } from './src/cmd-ops.mjs';
import { cmdPi } from './src/cmd-pi.mjs';

const commandNames = new Set([
  'login', 'accounts', 'limits', 'status', 'usage', 'proxy', 'remove', 'rm', 'rename',
  'run', 'sync', 'sessions', 'panes', 'adopt', 'doctor', 'prepare', 'dashboard',
  'stats', 'log', 'session', 'pi', 'completion', 'help', '--help',
]);
const sessionHookMode = process.argv[2] === '__session-hook';
const cmd = sessionHookMode ? '__session-hook' : (commandNames.has(process.argv[2]) ? process.argv[2] : 'run');
const forwardedArgs = cmd === 'run' && process.argv[2] === 'run' ? process.argv.slice(3) : process.argv.slice(2);

if (!sessionHookMode && ['setup', 'add'].includes(process.argv[2])) {
  console.error(`claude-roster: '${process.argv[2]}' was removed. Run 'claude-roster login' — the account is named after your email prefix.`);
  process.exit(1);
}
if (!sessionHookMode && process.argv[2] === 'list') {
  console.error("claude-roster: 'list' was removed. Run 'claude-roster accounts'.");
  process.exit(1);
}
if (!sessionHookMode && ['--version', '-v', 'version'].includes(process.argv[2])) {
  console.log(`${prog} ${toolVersion()}`);
  process.exit(0);
}
if (!sessionHookMode && !['run', 'help', '--help', 'login', 'proxy', 'pi'].includes(cmd) &&
    process.argv.slice(3).some(arg => arg === '--help' || arg === '-h')) {
  showSubcommandHelp(cmd);
}

async function promptFirstLogin() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(t(
      'No accounts configured yet. Sign in to add your first Claude subscription now? [Y/n] ',
      '还没有配置账号。现在登录添加第一个 Claude 官方订阅账号吗？[Y/n] '
    ));
    return !/^n/i.test(String(answer || '').trim());
  } finally {
    rl.close();
  }
}

if (cmd === '__session-hook') {
  runSessionHook();
} else if (cmd === 'session') {
  cmdSession();
} else if (cmd === 'login') {
  await cmdLogin();
} else if (cmd === 'accounts' && (process.argv.slice(3).includes('--brief') || process.argv.slice(3).includes('--paths'))) {
  cmdAccountsBrief();
} else if (cmd === 'status') {
  await cmdStatus();
} else if (cmd === 'limits' || cmd === 'accounts') {
  await cmdAccounts(cmd);
} else if (cmd === 'dashboard') {
  cmdDashboard();
} else if (cmd === 'usage') {
  await cmdUsage();
} else if (cmd === 'stats') {
  await cmdStats();
} else if (cmd === 'sync') {
  cmdSync();
} else if (cmd === 'sessions') {
  cmdSessions();
} else if (cmd === 'panes') {
  cmdPanes();
} else if (cmd === 'adopt') {
  cmdAdopt();
} else if (cmd === 'prepare') {
  cmdPrepare();
} else if (cmd === 'proxy') {
  cmdProxy();
} else if (cmd === 'remove' || cmd === 'rm') {
  await cmdRemove();
} else if (cmd === 'rename') {
  await cmdRename();
} else if (cmd === 'doctor') {
  await cmdDoctor();
} else if (cmd === 'log') {
  cmdLog();
} else if (cmd === 'run') {
  if (!configuredAccounts().length && await promptFirstLogin()) {
    const loginProc = spawn(process.execPath, [self, 'login'], { stdio: 'inherit', env: process.env });
    const code = await new Promise(resolve => loginProc.on('exit', c => resolve(c ?? 1)));
    if (code !== 0 || !configuredAccounts().length) process.exit(code || 1);
  }
  runSupervisor(forwardedArgs);
} else if (cmd === 'completion') {
  cmdCompletion();
} else if (cmd === 'pi') {
  await cmdPi();
} else {
  showMainHelp(cmd);
}
