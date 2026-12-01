#!/usr/bin/env node
// claude-roster hook: persist the Claude Code hook payload as an event file.
// Node-only so it works on macOS, Linux, and Windows.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
  const file = join(dir, `event-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    writeFileSync(file, input, { mode: 0o600 });
  } catch {
    // A failed event must never break Claude Code.
  }
  process.exit(0);
});
