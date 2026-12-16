// Pi launcher on the Claude subscription pool.
import { spawn } from 'node:child_process';
import { fail, isWin, logEvent, note, prog, root, t } from './env.mjs';
import { accountAlias, configuredAccounts, resolveAccount, setCooldown } from './state.mjs';
import { credentialsFor, oauthExpired, refreshOAuth } from './oauth.mjs';
import { rankAccountCandidates, readUsage, usageCooldownUntil } from './usage.mjs';

export async function cmdPi() {
  const names = configuredAccounts();
  if (!names.length) fail(t(`No accounts yet. Run ${prog} login.`, `还没有账号。运行 ${prog} login。`));
  const piArgs = process.argv.slice(3);
  let preferred = process.env.CLAUDE_ROSTER_ACCOUNT || null;
  const accountFlag = piArgs.indexOf('--account');
  if (accountFlag !== -1) {
    const value = piArgs[accountFlag + 1];
    if (!value || value.startsWith('-')) fail(t('--account needs an account name', '--account 需要一个账号名'));
    piArgs.splice(accountFlag, 2);
    const resolved = resolveAccount(value, names);
    if (!resolved) fail(t(`Unknown account: ${value}`, `未知账号: ${value}`));
    preferred = resolved;
  }
  if (!piArgs.some(arg => arg === '--provider' || arg.startsWith('--provider='))) {
    piArgs.unshift('--provider', 'anthropic');
  }
  const threshold5 = Number(process.env.CLAUDE_ROSTER_THRESHOLD || 100);
  const threshold7 = Number(process.env.CLAUDE_ROSTER_WEEKLY_THRESHOLD || threshold5);
  const strategy = process.env.CLAUDE_ROSTER_STRATEGY || 'best';
  const piBin = process.env.CLAUDE_ROSTER_PI_BIN || (isWin ? 'pi.cmd' : 'pi');
  const printMode = piArgs.some(arg => ['--print', '-p', '--mode'].includes(arg));
  const hasSelector = piArgs.some(arg => ['--continue', '-c', '--session', '--session-id', '--resume', '-r', '--fork'].includes(arg));
  const noSession = piArgs.includes('--no-session');
  const localCooldown = new Map();
  let attempts = 0;
  let currentName = null;
  let currentToken = null;
  let child = null;

  async function pickAccount() {
    const { available, skipped } = await rankAccountCandidates(names, {
      threshold5, threshold7, strategy, cooldown: localCooldown,
    });
    if (!available.length) {
      const unpaid = skipped.filter(item => item.skip === 'not-paid');
      if (unpaid.length && unpaid.length === skipped.length) {
        fail(t(`No Pro/Max/Ultra account found (${unpaid.map(item => item.name).join(', ')}). Add one: ${prog} login`,
          `没有找到 Pro/Max/Ultra 账号（${unpaid.map(item => item.name).join('，')}）。请运行 ${prog} login 添加。`));
      }
      const reasons = skipped.map(item => `${item.name}:${item.skip}`).join(', ') || 'none';
      fail(t(`No usable account (${reasons}). Check ${prog} accounts.`, `暂无可用账号（${reasons}）。运行 ${prog} accounts 查看。`));
    }
    const chosen = preferred && available.find(item => item.name === preferred);
    preferred = null;
    return chosen || available[0];
  }
  async function accessTokenFor(name) {
    let oauth = credentialsFor(name);
    if (oauthExpired(oauth)) oauth = (await refreshOAuth(name, oauth)) || credentialsFor(name);
    if (!oauth?.accessToken || oauthExpired(oauth)) return null;
    return oauth.accessToken;
  }
  const forward = signal => { if (child) { try { child.kill(signal); } catch { /* gone */ } } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  function spawnPi(resume) {
    return new Promise(resolve => {
      const args = [...piArgs];
      if (resume && !hasSelector && !noSession) args.push('--continue');
      const env = {
        ...process.env,
        ANTHROPIC_AUTH_TOKEN: currentToken,
        CLAUDE_ROSTER_ACCOUNT_NAME: currentName,
        CLAUDE_ROSTER_ROOT: root,
      };
      // The pool token must win over a stale API key/bearer in the environment.
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_OAUTH_TOKEN;
      // Never send the official OAuth token to an inherited third-party endpoint.
      delete env.ANTHROPIC_BASE_URL;
      delete env.ANTHROPIC_CUSTOM_HEADERS;
      let stderr = '';
      let settled = false;
      const done = value => { if (!settled) { settled = true; resolve(value); } };
      let spawned;
      try {
        spawned = spawn(piBin, args, { stdio: ['inherit', 'inherit', 'pipe'], env });
      } catch (error) {
        done({ code: 1, signal: null, stderr: error.message });
        return;
      }
      child = spawned;
      spawned.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-65_536);
        process.stderr.write(chunk);
      });
      spawned.on('error', error => {
        done({ code: 1, signal: null, stderr: `${stderr}\n${error.message}` });
      });
      spawned.on('exit', (code, signal) => {
        child = null;
        done({ code: code ?? (signal ? 1 : 0), signal, stderr });
      });
    });
  }

  for (;;) {
    const choice = await pickAccount();
    currentName = choice.name;
    currentToken = await accessTokenFor(currentName);
    if (!currentToken) {
      localCooldown.set(currentName, Date.now() + 5 * 60 * 1000);
      await setCooldown(currentName, Date.now() + 5 * 60 * 1000, 'pi credential unavailable').catch(() => {});
      attempts++;
      if (attempts >= 4) fail(t('No account has a usable credential; run login.', '没有账号有可用凭证；请运行 login。'));
      continue;
    }
    const result = await spawnPi(attempts > 0);
    if (result.code === 0) process.exit(0);
    if (result.signal) process.exit(result.signal === 'SIGINT' ? 130 : 143);
    const limited = /rate.?limit|usage.?limit|quota|too many requests|429/i.test(result.stderr || '');
    if (!limited || printMode || attempts >= 3) process.exit(result.code || 1);
    attempts++;
    const until = usageCooldownUntil(readUsage(currentName), threshold5, threshold7);
    localCooldown.set(currentName, until);
    await setCooldown(currentName, until, 'pi limit').catch(() => {});
    logEvent({ event: 'pi_switch', from: currentName, reason: 'limit', until });
    note(t(`Account ${accountAlias(currentName)} hit its limit; continuing on the next account.`,
      `账号 ${accountAlias(currentName)} 达到额度上限；用下一个账号继续。`));
  }
}
