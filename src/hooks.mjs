// Account auth inspection, Claude Code hook/statusline installation, and onboarding/trust preparation.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  ensureDir, fail, hook, legacyHookPattern, legacyHooks, readJson, readJsonStrict,
  root, t, withProfileLockSync, writeJsonAtomic, writePrivate, isWin,
} from './env.mjs';
import { profile, rememberAccount } from './state.mjs';
import { hookScript, runtimePaths, scriptCommand, spawnAccount } from './config.mjs';

export function pendingLoginFile() { return join(root, 'pending-login.json'); }

function readAuthStatus(name) {
  return new Promise(resolve => {
    let output = '';
    const child = spawnAccount(name, ['auth', 'status', '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { CC_OFFICIAL_SAFE: '1', CLAUDE_ROSTER_EVENT_DIR: '' },
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 40000);
    child.stdout.on('data', data => { if (output.length < 65536) output += data; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('exit', () => {
      clearTimeout(timer);
      // `auth status --json` exits 1 when logged out but still prints JSON.
      try { resolve(JSON.parse(output)); } catch { resolve(null); }
    });
  });
}
async function inspectAccount(name) {
  const status = await readAuthStatus(name);
  if (status) await rememberAccount(name, status);
  return status;
}
function isPaidAccount(status) {
  if (status?.loggedIn !== true) return false;
  const plans = [status?.planTier, status?.subscriptionType].filter(Boolean).map(value => String(value).toLowerCase());
  // Pro/Max/Ultra (including 5x/20x), Team, Enterprise, and org gateways are
  // usable. Only an explicitly free / plan-less account is treated as unpaid.
  if (!plans.length) return true;
  const free = plan => plan === 'free' || plan === 'none' || /(^|[_-])free($|[_-])/.test(plan);
  return !plans.every(free);
}

const sessionCommands = {
  'roster.md': 'claude-roster in-session commands',
  'roster-status.md': 'Show claude-roster account status and quota',
  'roster-limits.md': 'Show the claude-roster quota table',
  'roster-usage.md': 'Refresh stale usage and show claude-roster status',
  'roster-dashboard.md': 'Show the claude-roster quota dashboard once',
  'roster-stats.md': 'Show claude-roster token telemetry',
  'roster-doctor.md': 'Run the claude-roster health check',
  'roster-proxy.md': 'Show claude-roster default and per-account proxies',
  'roster-fix.md': 'Repair claude-roster hooks, statusline, and trust',
  'roster-accounts.md': 'List claude-roster accounts',
  'roster-login.md': 'Print the official login command for an account',
  'roster-switch.md': 'Print the exact command to continue this session on another account',
};

function writeSessionCommands(dir) {
  ensureDir(dir);
  // Migrate command files we installed under old names; leave user files alone.
  for (const file of readdirSync(dir)) {
    if (!/^(pool(\.md|-.+\.md)|(roster-(list|add|use)|claude-roster)\.md)$/.test(file)) continue;
    try {
      const text = readFileSync(join(dir, file), 'utf8');
      if (text.includes('[[claude-pool]]') || text.includes('[[claude-roster]]')) {
        rmSync(join(dir, file), { force: true });
      }
    } catch { /* non-critical */ }
  }
  for (const [file, description] of Object.entries(sessionCommands)) {
    const text = `---\ndescription: ${description}\ndisable-model-invocation: true\n---\n\n[[claude-roster]]\n`;
    writePrivate(join(dir, file), text);
  }
}

function installSessionCommands(name) {
  writeSessionCommands(join(profile(name), 'commands'));
}

function isSessionHookSpec(h) {
  const args = Array.isArray(h?.args) ? h.args : [];
  if (args.includes('__session-hook')) return true;
  return /[\\/]claude-(pool|roster)-session\.mjs$/.test(hookScript(h) || '');
}

function installSessionHook(dir) {
  ensureDir(dir);
  const rt = runtimePaths();
  const file = join(dir, 'settings.json');
  const parsed = readJsonStrict(file);
  if (!parsed.ok) fail(t(`Cannot parse ${file}; fix its JSON first`, `无法解析 ${file}，请先修复 JSON`));
  const data = parsed.data || {};
  if (typeof data !== 'object' || Array.isArray(data)) fail(t(`Cannot use ${file}; expected a JSON object`, `${file} 不是 JSON 对象`));
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  if (!Array.isArray(data.hooks.UserPromptSubmit)) data.hooks.UserPromptSubmit = [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 45)],
  });
  writeJsonAtomic(file, data);
  writeSessionCommands(join(dir, 'commands'));
}

function installHook(name) {
  const dir = profile(name);
  ensureDir(dir);
  const file = join(dir, 'settings.json');
  let data = {};
  if (existsSync(file)) {
    try { data = JSON.parse(readFileSync(file, 'utf8')); }
    catch { fail(t(`Cannot parse ${file}; fix its JSON first`, `无法解析 ${file}，请先修复 JSON`)); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      fail(t(`Cannot use ${file}; expected a JSON object`, `${file} 不是 JSON 对象`));
    }
  }
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  const rt = runtimePaths();
  const hookCommand = [scriptCommand(rt.hook, [], 10)];
  const isRosterHook = h => {
    const script = hookScript(h);
    return script === rt.hook || script === hook || legacyHookPattern.test(script || '');
  };

  // Remove the old bash hook so the same event is not written twice.
  for (const event of ['StopFailure', 'Stop', 'SessionStart', 'Notification']) {
    if (!Array.isArray(data.hooks[event])) continue;
    data.hooks[event] = data.hooks[event].filter(rule =>
      !rule.hooks?.some(h => legacyHooks.has(hookScript(h)) || legacyHooks.has(h.command)));
  }

  const hookEvents = ['StopFailure', 'Stop', 'SessionStart', 'Notification'];
  for (const event of hookEvents) if (!Array.isArray(data.hooks[event])) data.hooks[event] = [];
  // Drop every roster rule (including ones still pointing at the source/npx
  // path) and re-add canonical runtime-path rules. This migrates old installs
  // and applies the timeout/matcher changes instead of leaving them stale.
  for (const event of hookEvents) {
    data.hooks[event] = data.hooks[event].filter(rule => !rule.hooks?.some(isRosterHook));
  }
  // No matcher: Claude Code reports billing / org-policy failures under
  // several error types (permission_error, oauth_not_allowed_for_organization,
  // ...). The supervisor filters the payload, so record every StopFailure.
  data.hooks.StopFailure.push({ hooks: hookCommand });
  data.hooks.Stop.push({ hooks: hookCommand });
  data.hooks.SessionStart.push({ hooks: hookCommand });
  // Claude Code emits rate/usage limits through several notification types and
  // message texts; a narrow matcher would silently miss them. Record all
  // notifications (the supervisor filters the payload).
  data.hooks.Notification.push({ hooks: hookCommand });

  // In-session /roster commands: the main entry's hidden mode blocks the
  // prompt and answers locally. One file, no extra session binary to ship.
  data.hooks.UserPromptSubmit ??= [];
  data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
    !rule.hooks?.some(isSessionHookSpec));
  data.hooks.UserPromptSubmit.push({
    hooks: [scriptCommand(rt.self, ['__session-hook'], 45)],
  });

  const quote = value => `"${String(value).replace(/"/g, '\\"')}"`;
  const desiredStatusLine = isWin
    ? `${quote(process.execPath)} ${quote(rt.statusline)}`
    : quote(rt.statusline);
  // Older builds kept the replaced statusline under this private key; it is
  // never read and must not keep stale paths around.
  delete data._claudePool;
  delete data._claudeRoster;
  data.statusLine = { type: 'command', command: desiredStatusLine, refreshInterval: 5 };
  writeJsonAtomic(file, data);
  installSessionCommands(name);
}

function removeSessionHook(dir) {
  const file = join(dir, 'settings.json');
  const data = readJson(file, null);
  if (Array.isArray(data?.hooks?.UserPromptSubmit)) {
    data.hooks.UserPromptSubmit = data.hooks.UserPromptSubmit.filter(rule =>
      !rule.hooks?.some(isSessionHookSpec));
    if (!data.hooks.UserPromptSubmit.length) delete data.hooks.UserPromptSubmit;
    if (!Object.keys(data.hooks).length) delete data.hooks;
    writeJsonAtomic(file, data);
  }
  const commandsDir = join(dir, 'commands');
  if (existsSync(commandsDir)) {
    for (const file of readdirSync(commandsDir)) {
      if (!/^(?:claude-)?roster(\.md|-.+\.md)$/.test(file)) continue;
      const path = join(commandsDir, file);
      try {
        if (readFileSync(path, 'utf8').includes('[[claude-pool]]') ||
            readFileSync(path, 'utf8').includes('[[claude-roster]]')) {
          rmSync(path, { force: true });
        }
      } catch { /* non-critical */ }
    }
  }
}

function hookStatus(name) {
  const file = join(profile(name), 'settings.json');
  const data = readJson(file, null);
  if (!data) return { ok: false, missing: ['settings.json'] };
  const rt = runtimePaths();
  const isRosterHook = h => {
    const script = hookScript(h);
    return script === rt.hook || legacyHookPattern.test(script || '');
  };
  // Matchers are irrelevant here: older installs had a narrow StopFailure
  // matcher, newer ones have none; both count as installed.
  const events = ['StopFailure', 'Stop', 'SessionStart', 'Notification'];
  const missing = events.filter(event =>
    !(Array.isArray(data.hooks?.[event]) && data.hooks[event].some(rule => rule.hooks?.some(isRosterHook))));
  const statuslineOk = String(data.statusLine?.command || '').includes(basename(rt.statusline));
  if (!statuslineOk) missing.push('statusLine');
  const sessionOk = Array.isArray(data.hooks?.UserPromptSubmit) && data.hooks.UserPromptSubmit.some(rule =>
    rule.hooks?.some(isSessionHookSpec));
  if (!sessionOk) missing.push('UserPromptSubmit');
  return { ok: missing.length === 0, missing };
}

// Copy onboarding / project trust / bypass acceptance from accounts that have
// already gone through the prompts, so an account switch does not stall on
// "trust this folder" or the bypass warning. Never copies auth fields.
function prepareAccount(name, cwd, sourceName, allNames, forceCwdTrust = false) {
  try {
    withProfileLockSync(name, () => {
      const targetConfigPath = join(profile(name), '.claude.json');
      const targetSettingsPath = join(profile(name), 'settings.json');
      const configResult = readJsonStrict(targetConfigPath);
      const settingsResult = readJsonStrict(targetSettingsPath);
      // A malformed config belongs to the user's account. Skip the copy rather
      // than replacing their file with an incomplete merge.
      const target = configResult.ok && configResult.data && typeof configResult.data === 'object' && !Array.isArray(configResult.data)
        ? configResult.data
        : (configResult.ok ? {} : null);
      const beforeConfig = target ? JSON.stringify(target) : null;
      const sources = [];
      const addSource = dir => { if (dir && !sources.includes(dir)) sources.push(dir); };
      // Only carry state from the account we are switching away from (plus the
      // user's global config). Copying every account's trusted paths/bypass flag
      // into every other account would erase the isolation this tool promises.
      if (sourceName && sourceName !== name) addSource(profile(sourceName));
      addSource(join(homedir(), '.claude'));
      // Pre-pool official sessions keep their trust history here.
      addSource(join(homedir(), '.claude-official'));

      const onboardingKeys = [
        'hasCompletedOnboarding', 'lastOnboardingVersion', 'ccOnboardingFlags',
        'hasSeenTasksHint', 'lastReleaseNotesSeen', 'lastClawdEntranceVersion', 'hasOpenedAgentsView',
      ];
      const trustedPaths = new Set();
      if (forceCwdTrust && cwd) trustedPaths.add(cwd);
      let theme = null;
      let skipDangerous = false;

      for (const dir of sources) {
        const config = readJson(join(dir, '.claude.json'), null);
        if (config && target) {
          for (const key of onboardingKeys) {
            if (target[key] === undefined && config[key] !== undefined) target[key] = config[key];
          }
          if (config.hasCompletedOnboarding === true) target.hasCompletedOnboarding = true;
          if (config.lastOnboardingVersion !== undefined) target.lastOnboardingVersion = config.lastOnboardingVersion;
          // Trust is per absolute cwd. Carry every already-trusted project from
          // any account/default config, not just the current directory, so a
          // resumed session in another project does not stop on the trust prompt.
          for (const [projectPath, entry] of Object.entries(config.projects || {})) {
            if (entry?.hasTrustDialogAccepted === true) trustedPaths.add(projectPath);
          }
        }
        const settings = readJson(join(dir, 'settings.json'), null);
        if (settings) {
          if (!theme && settings.theme) theme = settings.theme;
          if (settings.skipDangerousModePermissionPrompt === true) skipDangerous = true;
        }
      }

      if (target) {
        target.projects ??= {};
        for (const projectPath of trustedPaths) {
          target.projects[projectPath] = { ...(target.projects[projectPath] || {}), hasTrustDialogAccepted: true };
        }
        // Only write if something actually changed, avoiding unnecessary races
        // with live Claude Code processes updating `.claude.json`.
        if (!configResult.data || JSON.stringify(target) !== beforeConfig) {
          writeJsonAtomic(targetConfigPath, target);
        }
      }

      const targetSettings = settingsResult.ok ? (settingsResult.data || {}) : null;
      if (targetSettings) {
        const copyBypass = process.env.CLAUDE_ROSTER_COPY_BYPASS !== '0';
        let changed = false;
        if (targetSettings.theme === undefined && theme) { targetSettings.theme = theme; changed = true; }
        if (copyBypass && skipDangerous && targetSettings.skipDangerousModePermissionPrompt !== true) {
          targetSettings.skipDangerousModePermissionPrompt = true;
          changed = true;
        }
        if (changed) writeJsonAtomic(targetSettingsPath, targetSettings);
      }
    });
  } catch { /* onboarding prep must never block a switch */ }
}

export {
  readAuthStatus, inspectAccount, isPaidAccount,
  sessionCommands, writeSessionCommands, installSessionCommands,
  isSessionHookSpec, installSessionHook, installHook, removeSessionHook, hookStatus, prepareAccount,
};
