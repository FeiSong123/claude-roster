# Changelog

All notable changes to `claude-roster` are documented here.

## 0.4.1 — 2026-12-17

### Added
- **Suspended / disabled account detection (`suspended`)**: classifies `account_disabled`, `account_suspended`, `account_banned`, `organization_disabled`, and `organization_suspended` at highest priority (`suspended > billing > on_hold > relogin`) across OAuth refresh, `StopFailure`, `Stop`, and headless `-p` transcript errors.
- **Persistent status & clear guidance**: `suspended` records survive `200` `/api/oauth/usage` or token refreshes, are skipped automatically during account selection (with fail-fast when no recoverable account remains), and appear in red across `accounts`, `status`, `dashboard`, `usage --json`, `doctor --json` (new `suspended` boolean in `authError`), and `/roster switch` advising users to verify at `https://claude.ai` rather than repeatedly retrying `login`.

### Changed
- **Test hygiene**: replaced leftover fixture placeholders in `test/cli.test.mjs` with generic names/ports; suite expanded to 47 automated CLI tests.

## 0.4.0 — 2026-12-16

### Added
- **Shell completion (`claude-roster completion bash|zsh`)**: prints a self-contained completion script for subcommands, common flags, `proxy`/`session`/`completion` sub-options, and dynamic account names; works via `eval "$(claude-roster completion zsh)"` or as an `fpath` file.
- **`doctor --json`**: emits a clean `{ ok, root, launcher, proxies, accounts, last, issues }` object (exit code 1 when issues are found).
- **`/roster proxy`** (alias `/roster-proxy`): shows the local proxy config in-session; `/roster switch <account>` now warns when the target is on hold or needs re-login.

### Changed
- **Modular `src/` architecture**: split the monolithic script into 14 cohesive, zero-dependency ESM modules (`env`, `state`, `config`, `oauth`, `hooks`, `usage`, `sessions`, `session-hook`, `supervisor`, `help`, `cmd-accounts`, `cmd-sessions`, `cmd-ops`, `cmd-pi`) with an acyclic dependency graph.
- **Self-contained `runtime/` mirroring**: `runtimePaths()` now mirrors `src/*.mjs` alongside the entrypoint under `~/.claude-roster/runtime/`, keeping hooks and `/roster` commands durable across `npx` cache cleanups and upgrades.
- **Interactive first-run onboarding**: running `claude-roster` on an interactive TTY with no accounts configured offers to launch `login` immediately (non-TTY scripts keep fast exit-1 quickstart).

### Fixed
- **Billing (403) detection & persistence**: detects `oauth_not_allowed_for_organization` / `payment is past due` both from `StopFailure` and from synthetic transcript API-error entries (including headless `-p` mode), persists them as `billing` auth errors (surviving `200` `/api/oauth/usage` or token refreshes until `login` or a clean turn), automatically fails over to healthy accounts, and exposes `status` / `auth_error` / `cooldown_until` / `stale` / `plan` / `active` on `usage --json`.
- **Account selection skips auth-broken accounts**: accounts with a recorded auth error (`account_on_hold`, refresh token missing/revoked) are skipped without spending the startup refresh budget; a requested `--account` that is skipped prints why and which account is used instead, and when no recoverable account remains the supervisor fails fast with `login <account>` guidance instead of waiting forever.
- **Security**: launched Claude Code and `pi` sessions now also strip inherited `ANTHROPIC_BASE_URL` / `ANTHROPIC_CUSTOM_HEADERS`, so official OAuth tokens are never sent to a third-party relay; `proxy` and `doctor` (including `--json`) redact proxy passwords (`user:***@host`) in output without touching `config.json`.
- **`doctor` reports auth problems**: flags on-hold / re-login accounts and expired credentials without a refresh token as actionable issues.
- **Statusline**: cached 5h/7d windows whose reset time has passed render as reset (0%) instead of a stale `98% ↻now`; the roster root now falls back to the `CLAUDE_CONFIG_DIR` parent, then `~/.claude-roster` / legacy `~/.claude-pool`; failed cache writes no longer leave `.tmp-*` files; default threshold aligned to 100.
- **`dashboard`**: status is now `on_hold` / `relogin` for auth-broken accounts, matching `accounts`.
- **`/roster <unknown>`** now points to `/roster help`; docs list the `CLAUDE_ROSTER_THRESHOLD` / `CLAUDE_ROSTER_WEEKLY_THRESHOLD` default as 100.

## 0.3.0 — 2026-12-16

### Added
- **Per-account & default proxy management (`claude-roster proxy`)**: configure global or dedicated per-account exit proxies (`http://`, `https://`, `socks5://`) in `~/.claude-roster/config.json`, propagated automatically to `run`, `login`, `usage`, and verified by `doctor`.
- **Zero-dependency PTY limit-dialog observer**: on macOS and Linux interactive TTYs, monitors Claude Code's modal limit dialogs via native `script` with double-confirmation (API 100% check or 2.5s idle-pause check) to fail over silently-stalled sessions in seconds without false-triggering on code/prose output.
- **Full account lifecycle**: added `claude-roster rename <old> <new>` (migrates profile dir, Keychain, state, usage, session origins, last-session pointers, and proxy binding) and `claude-roster remove <name>` (`rm`).
- **Machine-readable JSON everywhere**: added `accounts --json` / `limits --json`, and updated `usage --json` to report per-account `ok`/`error` fields (e.g., `account_on_hold`) without failing the whole command with exit code 1.
- **Universal subcommand `--help` / `-h`**: every subcommand now supports `--help` / `-h` cleanly with exit code 0 and zero side effects.
- **Clear auth status in `accounts` table**: accounts with `account_on_hold` or expired credentials display `on hold` / `re-login` directly in the status column, and explicitly renamed account IDs are displayed verbatim.

### Fixed
- Separated `api_updated_at` from `statusline_updated_at` so passive statusline ticks never starve authoritative `/api/oauth/usage` refreshes or the usage watchdog.
- Fixed `Number(null) === 0` bugs in `usageLimited()` and `weekly-first` sorting; expired windows now reset to `0` in `usageScore()`; limited accounts consistently use `usageCooldownUntil()`.
- Rebound `currentSessionId` on native `/resume` (`SessionStart` `source: "resume"`) and matched hard-linked transcripts by inode.
- Hardened `Stop`, `Notification`, `pending` precedence, `SIGTERM` → `SIGKILL` escalation, per-process `currentTranscriptPath` tracking, async `curl` I/O, cwd-scoped startup session linking, and per-account config locks.

## 0.2.0 — 2026-12-06
- Cross-account hard-linked session sharing (`sync`) for native `/resume`.
- In-session `/roster` slash commands via hidden `__session-hook`.
- Added `claude-roster pi` launcher and `dashboard` / `stats` commands.
