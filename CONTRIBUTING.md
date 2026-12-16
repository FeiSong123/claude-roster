# Contributing to `claude-roster`

`claude-roster` has zero third-party dependencies and targets Node.js >= 18.

## Project layout

```text
claude-roster.mjs              CLI entrypoint and subcommand dispatcher
claude-roster-hook.mjs         Claude Code hook writer (Stop / StopFailure / SessionStart / Notification)
claude-roster-statusline.mjs   Quota statusline renderer and cache updater
src/
├── env.mjs                    Paths, i18n, atomic JSON I/O, locks, logging, formatting
├── state.mjs                  Account registry, metadata cache, cooldowns, leases
├── config.mjs                 Proxy config, runtime/ mirroring, PTY helpers, process spawn
├── oauth.mjs                  macOS Keychain / Linux file credentials, OAuth refresh, curl wrappers
├── hooks.mjs                  Hook/statusline installation and trust/onboarding prep
├── usage.mjs                  Usage cache math, API polling, candidate ranking, login finalization
├── sessions.mjs               Cross-account hard-linked sessions, transcript parsing, tmux panes
├── session-hook.mjs           In-session /roster* UserPromptSubmit hook (0 tokens)
├── supervisor.mjs             L2 failover loop (hooks + PTY dialog observer + async watchdog)
├── help.mjs                   Bilingual CLI help and per-subcommand usage screens
├── cmd-accounts.mjs           Account lifecycle & quota views (login, accounts, status, dashboard, usage, rename, remove)
├── cmd-sessions.mjs           Session commands (session, stats, sync, sessions, panes, adopt, prepare)
├── cmd-ops.mjs                Operations & diagnostics (proxy, doctor, log)
└── cmd-pi.mjs                 Optional pi launcher on the subscription pool
test/cli.test.mjs              End-to-end CLI integration & regression suite
```

## Development checks

```bash
npm run check   # syntax check across entrypoint, hooks, tests, and src/*.mjs
npm test        # full integration test suite (no real Anthropic credentials required)
```

Keep dependencies at zero and preserve the acyclic module layering (`env` → `state` → `config` → `oauth` → `hooks`/`usage` → `supervisor` → CLI).
