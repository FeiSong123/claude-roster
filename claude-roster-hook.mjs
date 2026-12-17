#!/usr/bin/env node
// claude-roster hook: persist the Claude Code hook payload as an event file.
// Node-only so it works on macOS, Linux, and Windows.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Background sessions (`claude agents`, `claude attach`, slash forks) are owned
// by the Claude Code daemon; a roster supervisor cannot switch them. Forwarding
// their limit events would make the foreground supervisor hijack its own
// session and resume the background fork's transcript instead.
if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg' || process.env.CLAUDE_BG_BACKEND === 'daemon') process.exit(0);

const dir = process.env.CLAUDE_ROSTER_EVENT_DIR;
if (!dir) process.exit(0);

try {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
} catch {
  process.exit(0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (input.length < 1_000_000) input += chunk;
});
process.stdin.on('end', () => {
  const file = join(dir, `event-${String(Date.now()).padStart(15, '0')}-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  let payload = input;
  let event = null;
  try {
    event = JSON.parse(input);
    if (event && typeof event === 'object' && !Array.isArray(event)) {
      const configDir = process.env.CLAUDE_CONFIG_DIR || '';
      // Prefer the directory the session really uses over an inherited label.
      event._claude_roster_account = (/[\\/]accounts[\\/]([^\\/]+)$/.exec(configDir)?.[1]) ||
        process.env.CLAUDE_ROSTER_ACCOUNT_NAME || '';
      payload = JSON.stringify(event);
    }
  } catch { /* keep the raw payload */ }
  try {
    writeFileSync(file, payload, { mode: 0o600 });
  } catch {
    // A failed event must never break Claude Code.
  }
  // Show the switch notice as a system message above the input, not as a user
  // message. `systemMessage` is display-only and is not sent to the model.
  const notice = process.env.CLAUDE_ROSTER_RESUME_MESSAGE || '';
  if (notice && event && event.hook_event_name === 'SessionStart') {
    const at = Number(process.env.CLAUDE_ROSTER_RESUME_AT || 0);
    const source = String(event.source || '').toLowerCase();
    if ((!at || Date.now() - at < 5 * 60 * 1000) && source !== 'clear' && source !== 'compact') {
      process.stdout.write(JSON.stringify({ systemMessage: notice }) + '\n');
    }
  }
  process.exit(0);
});
