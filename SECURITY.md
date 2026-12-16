# Security

claude-roster manages OAuth credentials for several Claude Code subscriptions on one machine.
This document describes what it touches, where secrets live, and how to report a vulnerability.

## Architecture boundary (L2)

claude-roster is a supervisor around the **official `claude` binary**. It never replaces,
patches, or re-implements Claude Code, and it never sits in the request path between Claude Code
and Anthropic.

- **Official binary only.** Sessions are started by spawning the real `claude` executable
  (`CLAUDE_ROSTER_CLAUDE_BIN`, default `claude`) with a per-account `CLAUDE_CONFIG_DIR`.
  Login is the official `claude` OAuth flow.
- **Zero third-party relays.** All model traffic goes from Claude Code directly to Anthropic
  (optionally through a proxy *you* configure). claude-roster contacts only Anthropic endpoints
  itself: `platform.claude.com/v1/oauth/token` (token refresh), `api.anthropic.com/api/oauth/usage`
  (quota), and `api.anthropic.com/v1/models` (`doctor` proxy reachability probe).
- **Zero OAuth proxies.** Tokens are never sent to, brokered by, or shared with any non-Anthropic
  service.
- **Zero telemetry.** No analytics, crash reporting, or phone-home. `stats`, usage caches, and
  logs are local files only.
- **Zero runtime dependencies.** The npm package ships only Node built-ins (enforced by
  `npm run check`), which keeps the supply-chain surface to Node, `curl`, and (on macOS) `security`.

## Local credential & state model

All state lives under `~/.claude-roster/` (override with `CLAUDE_ROSTER_ROOT`):

| Path | Contents |
|---|---|
| `accounts/<name>/` | per-account Claude Code config dir (`CLAUDE_CONFIG_DIR`) |
| `accounts/<name>/.claude-roster-oauth.json` | fallback copy of that account's OAuth tokens |
| `accounts.json`, `config.json` | account metadata, default / per-account proxies |
| `runtime/` | stable copies of the hook, statusline, and entry scripts |
| usage cache, state, logs | quota snapshots, cooldowns, event log |

- **Permissions.** Directories are created `0700`; files are written `0600` (atomic temp-file +
  rename for JSON). On Windows, POSIX modes are best effort.
- **Per-account isolation.** Each account has its own config directory and credential entry.
  Switching accounts changes which directory a session uses; tokens are never copied between
  accounts. `~/.claude` is not modified; `session install` is the only opt-in that writes into
  another config directory, and only adds slash commands / hooks.
- **macOS Keychain.** Tokens are stored in the login Keychain under the same service names
  Claude Code uses (`Claude Code-<hash>` and the older `Claude Code-credentials-<hash>`, kept in
  sync). Writes go through `security -i` with the hex-encoded value on **stdin**, so the token
  is not in any process's argv. A merged credential store larger than roughly 1.9 KB exceeds
  `security -i`'s line limit; in that case it falls back to `security add-generic-password -X`
  with the value in argv (the same approach Claude Code itself uses), which is briefly visible
  to local process inspection by the same user or root.
- **Linux.** Claude Code's own `accounts/<name>/.credentials.json` is the primary store.
- **Fallback copy (all platforms).** Before any Keychain / credential-file write, the rotated
  tokens are written to `accounts/<name>/.claude-roster-oauth.json` (`0600`) so a refresh token
  that Anthropic has already rotated is never lost to a failed write.
- **Token transport.** For refresh and usage requests, the request body and `Authorization`
  header are written to short-lived `0600` files in the OS temp dir and passed to `curl` by
  `@file` reference, then deleted — tokens are never placed in `curl` argv.
- **Proxy credentials.** Proxy URLs (which may contain `user:password@`) are stored in plaintext
  in `config.json` (`0600`), exported to Claude Code as `HTTPS_PROXY` / `ALL_PROXY` etc., and
  passed to `curl` via `--proxy` in argv. `claude-roster proxy` and `doctor` (including
  `--json`) automatically redact the proxy password in their output (`user:***@host`), but
  `config.json` and the `curl --proxy` argv still hold the configured URL. Prefer a local
  unauthenticated proxy endpoint on shared machines.

Removing `~/.claude-roster` (and, on macOS, the matching Keychain items) removes all state.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through GitHub Security Advisories:
<https://github.com/FeiSong123/claude-roster/security/advisories/new>

Include the claude-roster version (`claude-roster --version`), Node version, OS, and a minimal
reproduction. Never include real tokens, Keychain contents, or proxy passwords. Fixes are
released as a new npm version; please verify against the latest release before reporting.
