// L2 failover supervisor: hook event watcher, zero-dep PTY limit observer, async usage watchdog, and auto-continue.
import { existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  ensureDir, ensureLauncher, fail, hasWrapper, isFiniteNum, isWin, logEvent, note,
  planLabel, prog, root, t, validEpoch, writeJsonAtomic,
} from './env.mjs';
import {
  acquireLease, accounts, heartbeatLease, readAccountsInfo, readState,
  releaseLease, releaseLeaseSync, resolveAccount, setCooldown,
} from './state.mjs';
import {
  detectPtyLimitDialog, hasScriptBin, spawnAccount, stripAnsi,
} from './config.mjs';
import { inspectAccount, installHook, isPaidAccount, prepareAccount } from './hooks.mjs';
import {
  rankAccountCandidates, readUsage, refreshUsage, usageCooldownUntil,
  usageDisplay, usageFile, usageLabel, usageLimited,
} from './usage.mjs';
import {
  descendants, lastUserText, linkSessionsInto, listSessions, processTable,
  projectHash, readLastSession, recordLastSession, sessionCwd,
} from './sessions.mjs';
import { lastSessionDir, lastSessionFile } from './env.mjs';

function skipReason(item) {
  switch (item.skip) {
    case 'on-hold': return t('account on hold', '账号已被暂停') + (item.authError ? ` — ${item.authError}` : '');
    case 'auth-error': return t('needs re-login', '需要重新登录') + (item.authError ? ` — ${item.authError}` : '');
    case 'not-paid': return t('no Pro/Max/Ultra subscription', '没有 Pro/Max/Ultra 订阅');
    case 'limited': return t('usage limit reached', '额度已用尽');
    case 'cooldown': return t('cooling down', '冷却中');
    default: return item.skip;
  }
}

export function runSupervisor(forwardedArgs) {
  const names = accounts();
  // Flags that shape how Claude Code runs, and can therefore be replayed when
  // the next account picks up the same transcript. Session selectors and the
  // positional prompt are deliberately excluded.
  const replayValueFlags = new Set([
    '--permission-mode', '--model', '--fallback-model', '--settings', '--effort',
    '--agent', '--setting-sources', '--permission-prompt-tool', '--agents', '--plugin-dir',
    '--append-system-prompt', '--append-system-prompt-file', '--system-prompt',
    '--system-prompt-file', '--max-turns', '--max-budget-usd',
  ]);
  // These take one or more values (e.g. --add-dir a b).
  const replayVariadicFlags = new Set([
    '--add-dir', '--mcp-config', '--allowedTools', '--allowed-tools',
    '--disallowedTools', '--disallowed-tools',
  ]);
  const replayBooleanFlags = new Set([
    '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions',
    '--strict-mcp-config', '--restricted', '--safe-mode', '--verbose',
  ]);
  const replayFlagValue = (input, index, flag) => {
    if (flag.includes('=')) return { value: flag, next: index };
    if (input[index + 1] === undefined) return null;
    return { value: [flag, input[index + 1]], next: index + 1 };
  };
  const replayableArgs = input => {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      const arg = input[i];
      if (arg === '--') break;
      if (!arg.startsWith('-')) continue;
      const flag = arg.split('=')[0];
      if (flag === '--resume' || flag === '-r') {
        if (i + 1 < input.length && !input[i + 1].startsWith('-')) i++;
        continue;
      }
      if (['--continue', '-c', '--fork-session', '--no-session-persistence', '--print', '-p'].includes(flag)) continue;
      if (replayBooleanFlags.has(flag)) { out.push(arg); continue; }
      if (replayVariadicFlags.has(flag)) {
        out.push(arg);
        if (flag === arg) {
          let j = i + 1;
          while (j < input.length && !input[j].startsWith('-')) { out.push(input[j]); j++; }
          i = j - 1;
        }
        continue;
      }
      if (replayValueFlags.has(flag)) {
        const picked = replayFlagValue(input, i, arg);
        if (!picked) continue;
        out.push(...(Array.isArray(picked.value) ? picked.value : [picked.value]));
        i = picked.next;
      }
    }
    return out;
  };
  ensureLauncher();
  ensureDir(root);
  // Ranking uses the usage caches maintained by the 10-minute in-use refresher;
  // no bulk refresh here, so starting many sessions does not burst the API.
  const runDir = join(root, 'runtime', `${process.pid}-${Date.now()}`);
  ensureDir(runDir);
  const claudeArgs = [...forwardedArgs];

  let preferred = process.env.CLAUDE_ROSTER_ACCOUNT || null;
  const accountFlag = claudeArgs.indexOf('--account');
  if (accountFlag !== -1) {
    if (!claudeArgs[accountFlag + 1] || claudeArgs[accountFlag + 1].startsWith('-')) fail(t('--account needs an account name', '--account 需要一个账号名'));
    preferred = claudeArgs[accountFlag + 1];
    claudeArgs.splice(accountFlag, 2);
  }
  if (preferred) {
    const requested = preferred;
    preferred = resolveAccount(requested, names);
    if (!preferred) fail(t(`Unknown account: ${requested}`, `未知账号: ${requested}`));
  }

  const resumeLast = claudeArgs.includes('--resume-last');
  if (resumeLast) {
    claudeArgs.splice(claudeArgs.indexOf('--resume-last'), 1);
    let last = readLastSession(preferred || null);
    // The recorded transcript may not exist yet (Claude writes asynchronously)
    // or may have been cleaned up; fall back to the newest session for this cwd.
    if (!last || !last.transcript_path || !existsSync(last.transcript_path)) {
      const fallback = listSessions(process.cwd(), 20).sessions.find(s => !preferred || s.account === preferred);
      if (fallback) {
        last = {
          account: names.includes(fallback.account) ? fallback.account : null,
          session_id: fallback.session_id,
          transcript_path: fallback.path,
          cwd: process.cwd(),
          updated_at: fallback.mtime,
        };
      }
    }
    if (!last || !last.transcript_path || !existsSync(last.transcript_path)) {
      fail(preferred
        ? t(`Account ${preferred} has no resumable last-session; run normally once, or use ${prog} sessions --cwd ${process.cwd()}`, `账号 ${preferred} 没有可恢复的 last-session；先正常跑一次，或用 ${prog} sessions --cwd ${process.cwd()}`)
        : t(`No resumable last-session; run ${prog} normally once (or find a path with ${prog} sessions)`, `没有可恢复的 last-session；先用 ${prog} 正常跑一次（或 ${prog} sessions 找路径）`));
    }
    if (!preferred && last.account && names.includes(last.account)) preferred = last.account;
    if (!claudeArgs.some(arg => arg === '--resume' || arg === '-r')) {
      claudeArgs.unshift('--resume', last.transcript_path);
    }
    try {
      const record = { ...last, updated_at: Date.now(), pid: process.pid };
      if (last.account) writeJsonAtomic(join(lastSessionDir, `${last.account}.json`), record);
      writeJsonAtomic(lastSessionFile, record);
    } catch { /* non-critical */ }
    note(t(`Resuming last-session ${last.session_id || basename(last.transcript_path)} (account ${last.account || '-'})`, `恢复 last-session ${last.session_id || basename(last.transcript_path)}（账号 ${last.account || '-'}）`));
  }

  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || threshold5);
  const strategy = process.env.CLAUDE_ROSTER_STRATEGY || 'best';
  const cooldown = new Map();
  const initial = readState();
  for (const name of names) {
    const until = Number(initial.accounts?.[name]?.cooldown_until || 0);
    if (until > Date.now()) cooldown.set(name, until);
  }

  let resume = null;
  let resumeCompleted = false;
  let child = null;
  let childStartedAt = 0;
  let currentName = null;
  let currentSessionId = null;
  let pending = null;
  let highUsage = null;
  let accountInvalid = false;
  let closing = false;
  let aborting = false;
  let usageTimer = null;
  let leaseTimer = null;
  let killTimers = [];
  let consecutiveFailovers = 0;
  let quickExitRetries = 0;
  let interrupted = false;
  const rateLimitStreak = new Map();
  let ptyLogPath = null;
  let ptyOffset = 0;
  let ptyTail = '';
  let ptyLastActivityAt = 0;
  let ptySuspect = null;
  const ptyMode = String(process.env.CLAUDE_ROSTER_PTY || 'auto').toLowerCase();
  const ptyEnabled = ptyMode !== '0' && ptyMode !== 'off' && !isWin && hasScriptBin() &&
    (ptyMode === 'force' || (!!process.stdin.isTTY && !!process.stdout.isTTY));
  const ptyIdleConfirmMs = Math.max(300, Number(process.env.CLAUDE_ROSTER_PTY_IDLE_MS) || 2500);
  const firstArgs = claudeArgs.filter((x, i) => !(i === 0 && x === '--'));
  const replayArgs = replayableArgs(firstArgs);
  const cliResumePath = (() => {
    const idx = firstArgs.findIndex(arg => arg === '--resume' || arg === '-r');
    if (idx !== -1 && firstArgs[idx + 1] && !firstArgs[idx + 1].startsWith('-')) {
      const candidate = firstArgs[idx + 1];
      if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    const eq = firstArgs.find(arg => arg.startsWith('--resume='));
    if (eq) {
      const candidate = eq.slice('--resume='.length);
      if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    return null;
  })();
  let currentTranscriptPath = cliResumePath;

  function sameFileOrPath(a, b) {
    if (!a || !b) return false;
    if (resolve(a) === resolve(b)) return true;
    try {
      const sa = statSync(a);
      const sb = statSync(b);
      return sa.dev === sb.dev && sa.ino === sb.ino;
    } catch { return false; }
  }
  function eventTimestamp(file) {
    const modern = /^event-(\d{13,})-/.exec(file);
    if (modern) return Number(modern[1]);
    const legacy = /^event-\d+-(\d{13,})-/.exec(file);
    if (legacy) return Number(legacy[1]);
    return null;
  }
  function clearKillTimers() {
    for (const timer of killTimers) clearTimeout(timer);
    killTimers = [];
  }
  function signalTree(pid, signal, includeRoot = true) {
    if (!pid) return;
    if (!isWin) {
      try {
        const table = processTable();
        for (const descPid of descendants(table, pid).reverse()) {
          try { process.kill(descPid, signal); } catch { /* already gone */ }
        }
      } catch { /* best effort */ }
    }
    if (includeRoot) {
      try { process.kill(pid, signal); } catch { /* already gone */ }
    }
  }
  function scheduleKill(targetChild) {
    if (!targetChild) return;
    clearKillTimers();
    const termTimer = setTimeout(() => {
      if (child !== targetChild) return;
      // Signal inner claude process first so `script` sees PTY EOF and restores
      // the outer terminal's termios cleanly before exiting.
      signalTree(targetChild.pid, 'SIGTERM', !ptyLogPath);
      if (ptyLogPath) {
        const outerTimer = setTimeout(() => {
          if (child === targetChild) {
            try { targetChild.kill('SIGTERM'); } catch { /* already gone */ }
          }
        }, 400);
        killTimers.push(outerTimer);
      }
    }, 1500);
    const killTimer = setTimeout(() => {
      if (child === targetChild) {
        logEvent({ event: 'force_kill', account: currentName });
        signalTree(targetChild.pid, 'SIGKILL', true);
      }
    }, 6500);
    killTimers.push(termTimer, killTimer);
  }
  function setPending(next) {
    // Once a hard interruption (completed=false) is recorded, never let a
    // subsequent soft Stop (completed=true) overwrite it during the kill window.
    if (pending && !pending.completed && next.completed) return;
    if (pending && !pending.completed && !next.completed) return;
    pending = next;
  }
  function triggerPtyFailover(name, match, source, usage = null) {
    if (!child || closing || pending || aborting || name !== currentName) return;
    setPending({
      reason: '限额错误',
      completed: false,
      five_hour: usage?.five_hour,
      seven_day: usage?.seven_day,
      five_hour_reset_at: usage?.five_hour_reset_at,
      seven_day_reset_at: usage?.seven_day_reset_at,
      transcript_path: currentTranscriptPath || resume || undefined,
    });
    closing = true;
    scheduleKill(child);
    logEvent({ event: 'usage_limit', account: name, match, source, five_hour: usage?.five_hour, seven_day: usage?.seven_day });
  }
  function pollPtyOutput() {
    if (!ptyLogPath || !child || closing || pending || aborting) return;
    let st;
    try { st = statSync(ptyLogPath); } catch { return; }
    if (st.size > ptyOffset) {
      const toRead = Math.min(65_536, st.size - ptyOffset);
      const buf = Buffer.alloc(toRead);
      let fd = null;
      let n = 0;
      try {
        fd = openSync(ptyLogPath, 'r');
        n = readSync(fd, buf, 0, toRead, ptyOffset);
      } catch { n = 0; }
      finally { if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } } }
      if (n > 0) {
        ptyOffset += n;
        ptyLastActivityAt = Date.now();
        const chunk = stripAnsi(buf.subarray(0, n).toString('utf8'));
        ptyTail = (ptyTail + chunk).slice(-4096);
        if (!ptySuspect) {
          const match = detectPtyLimitDialog(ptyTail);
          if (match) {
            const observedName = currentName;
            const suspect = { match, seenAt: Date.now(), offsetAtDetect: ptyOffset, checking: true };
            ptySuspect = suspect;
            // Double-confirm: immediately check authoritative API usage so real
            // 100% limits switch in ~1s without false-triggering on code/prose.
            refreshUsage(observedName, 0, { timeoutMs: 4000 }).then(ok => {
              if (ptySuspect !== suspect) return;
              const usage = readUsage(observedName);
              if (ok && usageLimited(usage, 100, 100)) {
                triggerPtyFailover(observedName, match, 'pty+api', usage);
              } else {
                suspect.checking = false;
              }
            }).catch(() => {
              if (ptySuspect === suspect) suspect.checking = false;
            });
          }
        }
      }
    }
    if (ptySuspect && !ptySuspect.checking && !pending && !closing && child) {
      // If Claude kept streaming significant text after the phrase appeared, it
      // was discussion/code output rather than a blocking modal limit dialog.
      if (ptyOffset - ptySuspect.offsetAtDetect > 512) {
        ptySuspect = null;
      } else if (Date.now() - ptyLastActivityAt >= ptyIdleConfirmMs) {
        const usage = readUsage(currentName, { allowStale: true });
        triggerPtyFailover(currentName, ptySuspect.match, 'pty+idle', usage);
      }
    }
  }

  const hudMode = (() => {
    const value = String(process.env.CLAUDE_ROSTER_HUD || 'card').toLowerCase();
    return ['off', 'line', 'card'].includes(value) ? value : 'card';
  })();
  function showHud(name, display, plan, usage, shared, previousName) {
    if (hudMode === 'off') return;
    const usageText = usage ? usageDisplay(usage) : t('usage unknown', '用量未知');
    const extras = [`switch ${threshold5}/${threshold7}`];
    if (shared) extras.push(t('shared', '共享'));
    if (resume) extras.push(t('resumed', '续会话'));
    const label = display || name;
    if (!process.stderr.isTTY) {
      note(t(`Using ${label}${plan}`, `使用 ${label}${plan}`));
      return;
    }
    const target = previousName ? `${previousName} → ${label}` : label;
    if (hudMode === 'line') {
      process.stderr.write(`${prog}: ${target}${plan} │ ${usageText} │ ${extras.join(' · ')}\n`);
      return;
    }
    const prefix = `${prog}: `;
    const pad = ' '.repeat(prefix.length);
    process.stderr.write(`${prefix}${target}${plan}\n`);
    process.stderr.write(`${pad}${usageText} │ ${extras.join(' · ')}\n`);
  }

  logEvent({ event: 'run_start', args: firstArgs.join(' '), strategy, threshold5, threshold7 });

  function drainEvents() {
    let files;
    try { files = readdirSync(runDir).filter(x => x.startsWith('event-')); } catch { return; }
    files.sort((a, b) => {
      if (a === 'event-usage.json' && b !== 'event-usage.json') return -1;
      if (b === 'event-usage.json' && a !== 'event-usage.json') return 1;
      const ta = eventTimestamp(a);
      const tb = eventTimestamp(b);
      if (ta !== null && tb !== null && ta !== tb) return ta - tb;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const file of files) {
      const path = join(runDir, file);
      let event;
      try { event = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      rmSync(path, { force: true });

      // Events from a different account (for example a background fork that
      // inherited this supervisor's event dir) must not be attributed to the
      // account currently in use.
      const sourceAccount = event._claude_roster_account || (event.kind === 'usage' ? event.account : '');
      if (sourceAccount && currentName && sourceAccount !== currentName) continue;

      // Same-account nested sessions (a fork, a background agent) inherit this
      // event directory. Bind to the supervised session id so they cannot pause
      // or resume the foreground conversation.
      const sourceSession = typeof event.session_id === 'string' ? event.session_id : '';
      const sourceTranscript = typeof event.transcript_path === 'string' ? event.transcript_path : '';
      if (sourceSession) {
        // A resumed process should keep its session id; if Claude Code changes
        // it (or opens the hard-linked path under the new account), matching
        // path or inode still identifies the supervised conversation.
        const trackedTranscript = resume || currentTranscriptPath;
        const sameTranscript = !!trackedTranscript && !!sourceTranscript &&
          sameFileOrPath(sourceTranscript, trackedTranscript);
        // `/clear`, `/compact`, and native `/resume` legitimately switch the
        // session id in the same live foreground process, so their SessionStart
        // is authoritative. A nested `claude` (source startup/fork) is not.
        const rebind = event.hook_event_name === 'SessionStart' &&
          /^(clear|compact|resume)$/i.test(String(event.source || ''));
        if (rebind) {
          currentSessionId = sourceSession;
          if (sourceTranscript && isAbsolute(sourceTranscript)) currentTranscriptPath = sourceTranscript;
        } else if (sameTranscript) currentSessionId = sourceSession;
        else if (!currentSessionId) currentSessionId = sourceSession;
        else if (sourceSession !== currentSessionId) continue;
      }
      if (sourceTranscript && isAbsolute(sourceTranscript) && existsSync(sourceTranscript)) {
        currentTranscriptPath = sourceTranscript;
      }

      if (event.kind === 'usage') {
        if (currentName) {
          const existing = readUsage(currentName, { allowStale: true }) || {};
          const merged = { ...existing };
          if (isFiniteNum(event.five_hour)) {
            merged.five_hour = event.five_hour;
            if (validEpoch(event.five_hour_reset_at) !== null) merged.five_hour_reset_at = event.five_hour_reset_at;
          }
          if (isFiniteNum(event.seven_day)) {
            merged.seven_day = event.seven_day;
            if (validEpoch(event.seven_day_reset_at) !== null) merged.seven_day_reset_at = event.seven_day_reset_at;
          }
          merged.statusline_updated_at = Date.now();
          merged.updated_at = Date.now();
          try { writeJsonAtomic(usageFile(currentName), merged); } catch { /* cache only */ }
        }
        const fiveUsed = isFiniteNum(event.five_hour) ? event.five_hour : -1;
        const weekUsed = isFiniteNum(event.seven_day) ? event.seven_day : -1;
        // At 100% Claude Code pauses the turn until the window resets and may
        // emit no Stop/StopFailure at all (it shows "continuing automatically
        // at ..."). Waiting for a turn boundary would leave the session stuck on
        // a dead account, so switch as soon as the exhausted window is reported.
        if ((fiveUsed >= 100 || weekUsed >= 100) && !pending && child && !closing) {
          setPending({ ...event, reason: '限额错误', completed: false });
          closing = true;
          scheduleKill(child);
          logEvent({ event: 'usage_limit', account: currentName, five_hour: event.five_hour, seven_day: event.seven_day });
        }
        if (fiveUsed >= threshold5 || weekUsed >= threshold7) highUsage = { ...event, _at: Date.now() };
        continue;
      }

      if (['SessionStart', 'Stop', 'StopFailure', 'Notification'].includes(event.hook_event_name)) {
        recordLastSession(currentName, event);
      }

      const notificationType = String(event.notification_type || '').toLowerCase();
      const nonLimitNotification = ['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'auth_success'].includes(notificationType);
      const notificationText = `${event.notification_type || ''} ${event.title || ''} ${event.message || ''}`;
      // Claude Code's pause dialog says "You've hit your 5-hour limit" /
      // "limit resets 2:20am". Match specific limit phrases only, and ignore
      // normal permission/idle prompts so unrelated text cannot false-trigger.
      const limitNotice = !nonLimitNotification && (notificationType === 'rate_limit' ||
        /rate.?limit|usage.?limit|limit reached|5.?hour limit|7.?day limit|weekly limit|hit your .*limit|limit resets|out of extra usage/i.test(notificationText));
      const switchErrors = ['rate_limit', 'billing_error', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'cloud_credential_error'];
      if (event.hook_event_name === 'Notification' && !event.agent_id && limitNotice) {
        setPending({ ...event, reason: '限额错误', completed: false });
      } else if (event.hook_event_name === 'StopFailure' && switchErrors.includes(event.error) && !event.agent_id) {
        setPending({
          ...event,
          reason: event.error === 'rate_limit' ? '限额错误' : '订阅或登录状态失效',
          completed: false,
        });
      } else if (event.hook_event_name === 'Stop' && !event.agent_id) {
        // A clean Stop means the turn finished normally; reset consecutive
        // failover counter and clear any unconfirmed PTY suspect.
        if (!pending) {
          consecutiveFailovers = 0;
          ptySuspect = null;
        }
        const noBgTasks = !Array.isArray(event.background_tasks) || event.background_tasks.length === 0;
        const noCrons = !Array.isArray(event.session_crons) || event.session_crons.length === 0;
        if (((highUsage && Date.now() - highUsage._at < 5 * 60_000) || accountInvalid) && noBgTasks && noCrons) {
          setPending({
            ...event,
            reason: accountInvalid ? '订阅已失效'
              : `用量接近上限 (5h ${highUsage?.five_hour ?? '-'}%, 7d ${highUsage?.seven_day ?? '-'}%)`,
            completed: true,
          });
        }
      }

      if (pending && child && !closing) {
        closing = true;
        scheduleKill(child);
      }
    }
    pollPtyOutput();
  }

  const watcher = setInterval(drainEvents, 250);
  const membershipWatcher = setInterval(async () => {
    if (!child || !currentName || closing || aborting) return;
    const status = await inspectAccount(currentName);
    if (status && !isPaidAccount(status)) accountInvalid = true;
  }, 30 * 60 * 1000);

  function stopLeaseTimer() { if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; } }
  function startLeaseTimer(name) {
    stopLeaseTimer();
    leaseTimer = setInterval(() => heartbeatLease(name), 30_000);
  }
  function finish(code) {
    clearInterval(watcher);
    clearInterval(membershipWatcher);
    if (usageTimer) clearInterval(usageTimer);
    clearKillTimers();
    stopLeaseTimer();
    releaseLeaseSync(currentName);
    try { rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }

  async function start() {
    if (aborting) return;
    pending = null;
    highUsage = null;
    const { available, skipped } = await rankAccountCandidates(names, { threshold5, threshold7, strategy, cooldown });
    if (aborting) return;
    if (!available.length) {
      const unpaid = skipped.filter(item => item.skip === 'not-paid');
      if (unpaid.length && unpaid.length === skipped.length) {
        fail(t(`No Pro/Max/Ultra account found (${unpaid.map(item => item.name).join(', ')}). Add one: ${prog} login`, `没有找到 Pro/Max/Ultra 账号（${unpaid.map(item => item.name).join('，')}）。请运行 ${prog} login 添加。`));
      }
      // Unpaid and auth-broken accounts cannot recover by waiting; if every
      // skipped account is one of those (and at least one needs re-login),
      // fail fast with an actionable message instead of looping forever.
      const unrecoverable = ['not-paid', 'auth-error', 'on-hold'];
      if (skipped.length && skipped.every(item => unrecoverable.includes(item.skip)) &&
          skipped.some(item => item.skip === 'auth-error' || item.skip === 'on-hold')) {
        const lines = skipped.map(item => `  - ${item.name}: ${skipReason(item)}`).join('\n');
        fail(t(
          `No usable account:\n${lines}\nRe-authenticate with: ${prog} login <account>   (or inspect: ${prog} accounts)`,
          `没有可用账号：\n${lines}\n请运行 ${prog} login <账号> 重新登录（或用 ${prog} accounts 查看）`,
        ));
      }
      const now = Date.now();
      const next = skipped.length
        ? Math.min(...skipped.map(item => Number(item.until) || now + 30_000))
        : now + 30_000;
      const delay = Math.max(1000, Math.min(next - now, 15 * 60 * 1000));
      const resumeAt = new Date(next).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      note(t(`No usable account; re-checking in ${Math.ceil(delay / 1000)}s (earliest reset ${resumeAt})`,
        `暂无可用账号（最早 ${resumeAt} 恢复），后台等待 ${Math.ceil(delay / 1000)} 秒后自动复查`));
      setTimeout(start, delay);
      return;
    }
    const choice = (preferred && available.find(item => item.name === preferred)) || available[0];
    if (preferred && choice.name !== preferred) {
      const missed = skipped.find(item => item.name === preferred);
      if (missed) {
        note(t(`Requested account ${preferred} skipped (${skipReason(missed)}); using ${choice.name} instead`,
          `请求的账号 ${preferred} 已跳过（${skipReason(missed)}），改用 ${choice.name}`));
      }
    }
    preferred = null;
    const previousName = currentName;
    const name = choice.name;
    currentName = name;
    installHook(name);
    prepareAccount(name, process.cwd(), previousName, names, hasWrapper);
    const activeResume = resume || currentTranscriptPath;
    const resumeCwd = activeResume ? sessionCwd(activeResume) : null;
    if (resumeCwd && resumeCwd !== process.cwd()) prepareAccount(name, resumeCwd, previousName, names, true);
    const shared = !!choice.leased;
    await acquireLease(name);
    startLeaseTimer(name);
    if (shared) {
      logEvent({ event: 'pick_shared', account: name, strategy, usage: usageLabel(choice.usage) });
    }
    logEvent({ event: 'pick', account: name, strategy, usage: usageLabel(choice.usage), shared });

    // On failover, replay the flags that shape the run (permission mode, model,
    // settings, MCP, allowed tools, dirs). The positional prompt and session
    // selectors are not replayed.
    const autoContinue = process.env.CLAUDE_ROSTER_AUTO_CONTINUE !== '0';
    const lastUser = resume ? lastUserText(resume) : '';
    const alreadyNoted = /^Continue from the last completed step\./.test(lastUser) ||
      /\[claude-roster\]/.test(lastUser) && /(account limit|账号额度中断)/.test(lastUser);
    const tooManyFailovers = consecutiveFailovers >= Math.max(names.length, 3);
    if (tooManyFailovers && resume && !resumeCompleted && autoContinue) {
      logEvent({ event: 'auto_continue_paused', account: name, consecutiveFailovers });
      note(t('Multiple accounts failed consecutively; paused auto-continue so you can inspect the session.',
        '多个账号连续触发中断；已暂停自动续发，避免重复追加提示。'));
    }
    const hiddenNote = 'Continue the same task from the current state. Check what has already been done and do not repeat completed steps.';
    const continuePrompt = t('Continue', '继续');
    const addContinue = resume && !resumeCompleted && autoContinue && !alreadyNoted && !tooManyFailovers;
    let args = resume ? ['--resume', resume, ...replayArgs] : firstArgs;
    if (addContinue) {
      // Keep the visible conversation to one short prompt; the detailed
      // instruction goes into the system prompt, invisible in the transcript.
      const flagIndex = args.indexOf('--append-system-prompt');
      const eqIndex = args.findIndex(arg => arg.startsWith('--append-system-prompt='));
      if (flagIndex !== -1 && args[flagIndex + 1] !== undefined) {
        args[flagIndex + 1] += `\n\n${hiddenNote}`;
        args.push('--', continuePrompt);
      } else if (eqIndex !== -1) {
        args[eqIndex] += `\n\n${hiddenNote}`;
        args.push('--', continuePrompt);
      } else {
        // Putting --append-system-prompt right before the positional prompt
        // also terminates any preceding variadic flag (--allowedTools, --add-dir).
        args = [...args, '--append-system-prompt', hiddenNote, continuePrompt];
      }
    }
    const meta = readAccountsInfo()[name] || {};
    const display = meta.prefix || meta.email || name;
    // Do not narrate account switches or quota state to the model/UI: the
    // statusline already shows the account, and that wording can trip the
    // model's safety classifier. A neutral nudge is enough.
    const resumeNotice = resume && !resumeCompleted && addContinue
      ? t('claude-roster: continuing.', 'claude-roster: 继续。')
      : '';
    currentSessionId = activeResume ? basename(activeResume, '.jsonl') : null;
    if (activeResume) {
      currentTranscriptPath = activeResume;
      recordLastSession(name, {
        session_id: basename(activeResume, '.jsonl'),
        transcript_path: activeResume,
        cwd: resumeCwd || process.cwd(),
      });
    }
    const plan = meta.plan || meta.planLabel ? ` · ${planLabel(meta.plan || meta.planLabel)}` : '';
    showHud(name, display, plan, choice.usage, shared, previousName);
    closing = false;
    highUsage = null;
    accountInvalid = false;
    // Mirror sessions only for the active project directory so startup stays
    // fast on large histories and network filesystems; `sync` handles all projects.
    linkSessionsInto(name, {
      projectSlugs: [projectHash(process.cwd()), ...(resumeCwd ? [projectHash(resumeCwd)] : [])],
    });

    childStartedAt = Date.now();
    ptyLogPath = ptyEnabled ? join(runDir, `pty-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.log`) : null;
    ptyOffset = 0;
    ptyTail = '';
    ptyLastActivityAt = Date.now();
    ptySuspect = null;
    if (ptyLogPath) {
      try { writeFileSync(ptyLogPath, '', { mode: 0o600 }); } catch { ptyLogPath = null; }
    }
    child = spawnAccount(name, args, {
      stdio: 'inherit',
      cwd: process.cwd(),
      ptyLog: ptyLogPath,
      env: {
        CLAUDE_ROSTER_ROOT: root,
        CLAUDE_ROSTER_EVENT_DIR: runDir,
        CLAUDE_ROSTER_ACCOUNT_NAME: name,
        CLAUDE_ROSTER_THRESHOLD: String(threshold5),
        CLAUDE_ROSTER_WEEKLY_THRESHOLD: String(threshold7),
        ...(resumeNotice
          ? { CLAUDE_ROSTER_RESUME_MESSAGE: resumeNotice, CLAUDE_ROSTER_RESUME_AT: String(Date.now()) }
          : {}),
      },
    });
    child.on('error', e => fail(t(`Failed to start: ${e.message}`, `启动失败: ${e.message}`)));
    child.on('exit', async (code, signal) => {
      clearKillTimers();
      child = null;
      const exitedPtyLog = ptyLogPath;
      ptyLogPath = null;
      ptySuspect = null;
      if (exitedPtyLog) { try { rmSync(exitedPtyLog, { force: true }); } catch { /* ignore */ } }
      const runDurationMs = Date.now() - childStartedAt;
      stopLeaseTimer();
      await releaseLease(name);
      if (aborting) return finish(143);
      drainEvents();
      if (runDurationMs >= 120_000) quickExitRetries = 0;
      if (!pending) {
        // A launcher/transport failure (the proxy or the network is down)
        // exits non-zero within seconds. Do not end the whole session for
        // that: keep the supervisor alive and retry with backoff, so the
        // conversation resumes by itself when the proxy comes back.
        if (!interrupted && code !== 0 && runDurationMs < 120_000) {
          quickExitRetries += 1;
          if (quickExitRetries <= 12) {
            const delay = Math.min(30_000 * quickExitRetries, 5 * 60_000);
            note(t(`Launcher exited (${code}); retrying in ${Math.round(delay / 1000)}s`,
              `启动失败（${code}）；${Math.round(delay / 1000)} 秒后自动重试`));
            setTimeout(start, delay);
            return;
          }
        }
        return finish(code ?? (signal ? 1 : 0));
      }
      quickExitRetries = 0;

      const event = pending;
      pending = null;
      if (runDurationMs >= 120_000) rateLimitStreak.delete(name);
      if (runDurationMs >= 60_000 || event.completed) consecutiveFailovers = 0;
      else consecutiveFailovers++;

      const diskUsage = readUsage(name, { allowStale: true });
      const mergedUsage = {
        five_hour: isFiniteNum(event.five_hour) ? event.five_hour
          : isFiniteNum(highUsage?.five_hour) ? highUsage.five_hour : diskUsage?.five_hour,
        seven_day: isFiniteNum(event.seven_day) ? event.seven_day
          : isFiniteNum(highUsage?.seven_day) ? highUsage.seven_day : diskUsage?.seven_day,
        five_hour_reset_at: validEpoch(event.five_hour_reset_at) ??
          validEpoch(highUsage?.five_hour_reset_at) ?? validEpoch(diskUsage?.five_hour_reset_at),
        seven_day_reset_at: validEpoch(event.seven_day_reset_at) ??
          validEpoch(highUsage?.seven_day_reset_at) ?? validEpoch(diskUsage?.seven_day_reset_at),
      };
      const resetUntil = usageCooldownUntil(mergedUsage, threshold5, threshold7, null);
      const invalid = event.reason === '订阅已失效' || event.reason === '订阅或登录状态失效';
      let until;
      if (invalid) {
        until = Date.now() + 30 * 60 * 1000;
      } else if (resetUntil) {
        until = resetUntil;
        rateLimitStreak.delete(name);
      } else if (event.reason === '限额错误') {
        // Escalate backoff when rate_limit repeats without an authoritative
        // reset timestamp (typical of per-model limits where overall 5h/7d < 90%).
        const streak = (rateLimitStreak.get(name) || 0) + 1;
        rateLimitStreak.set(name, streak);
        const backoffMinutes = streak === 1 ? 5 : streak === 2 ? 15 : 30;
        until = Date.now() + backoffMinutes * 60 * 1000;
      } else {
        until = Date.now() + 30 * 1000;
      }
      cooldown.set(name, until);
      await setCooldown(name, until, event.reason);
      logEvent({ event: 'switch', from: name, reason: event.reason, until });

      let path = event.transcript_path;
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        path = currentTranscriptPath;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        path = resume;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        // Only fall back to the per-account file if it belongs to THIS supervisor
        // process; otherwise a shared account would hijack another terminal's session.
        const ownLast = readLastSession(name);
        if (ownLast?.pid === process.pid) path = ownLast.transcript_path;
      }
      if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) {
        note(t('Limit event has no resumable transcript; continuing as a new session', '限额事件缺少可恢复的 transcript，改为新会话继续'));
        logEvent({ event: 'resume_missing', account: name });
        resume = null;
        currentTranscriptPath = null;
        resumeCompleted = false;
      } else {
        resume = path;
        currentTranscriptPath = path;
        resumeCompleted = !!event.completed;
      }
      preferred = null;
      start();
    });
  }

  // In a foreground TTY, the kernel delivers Ctrl-C SIGINT to the child directly;
  // forwarding it again would double-SIGINT Claude Code. Just cancel any pending switch.
  process.on('SIGINT', () => { interrupted = true; pending = null; clearKillTimers(); if (!child) finish(130); });
  process.on('SIGTERM', () => { aborting = true; pending = null; clearKillTimers(); if (child) child.kill('SIGTERM'); else finish(143); });
  process.on('SIGHUP', () => { aborting = true; pending = null; clearKillTimers(); if (child) child.kill('SIGHUP'); else finish(129); });
  process.on('exit', () => releaseLeaseSync(currentName));
  // Claude Code's "You've hit your 5-hour limit" dialog sometimes appears
  // without any Stop/StopFailure/Notification hook (the session then sits on
  // the dialog until the user answers it). Poll the authoritative API usage
  // every 10 minutes (override with CLAUDE_ROSTER_WATCHDOG_MS) and fail over
  // as soon as a window hits 100%.
  const watchdogIntervalMs = Math.max(15_000, Number(process.env.CLAUDE_ROSTER_WATCHDOG_MS) || 10 * 60 * 1000);
  const usageWatchdog = async () => {
    if (!currentName || !child || closing || pending || aborting) return;
    const name = currentName;
    const ok = await refreshUsage(name, watchdogIntervalMs, { timeoutMs: 8000 }).catch(() => false);
    if (!ok || name !== currentName || !child || closing || pending) return;
    const usage = readUsage(name);
    if (!usageLimited(usage, 100, 100)) return;
    setPending({
      reason: '限额错误',
      completed: false,
      five_hour: usage?.five_hour,
      seven_day: usage?.seven_day,
      five_hour_reset_at: usage?.five_hour_reset_at,
      seven_day_reset_at: usage?.seven_day_reset_at,
      transcript_path: currentTranscriptPath || resume || undefined,
    });
    closing = true;
    scheduleKill(child);
    logEvent({ event: 'usage_limit', account: name, five_hour: usage?.five_hour, seven_day: usage?.seven_day, source: 'watchdog' });
  };
  usageTimer = setInterval(usageWatchdog, watchdogIntervalMs);
  start();
}
