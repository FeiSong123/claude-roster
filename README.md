# claude-roster

[![CI](https://github.com/FeiSong123/claude-roster/actions/workflows/ci.yml/badge.svg)](https://github.com/FeiSong123/claude-roster/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/claude-roster)](https://www.npmjs.com/package/claude-roster)
[![license](https://img.shields.io/npm/l/claude-roster)](LICENSE)
[![node](https://img.shields.io/node/v/claude-roster)](https://nodejs.org)

[Quick start](#quick-start) · [How switching works](#how-switching-works) · [Commands](#usage) · [Comparison](#how-it-compares) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [中文速览](#中文速览)

Zero-dependency multi-account supervisor for **Claude Code official subscriptions**. It launches
your existing `claude` binary, isolates each subscription in its own `CLAUDE_CONFIG_DIR`, picks the
account with the most remaining 5h/7d quota, skips billing/auth-broken accounts automatically, and
switches at a clean turn boundary by resuming the exact transcript. It does **not** patch, proxy,
replace, or redistribute Claude Code.

The statusline always shows which account is carrying the conversation and how much of both
quota windows is used:

![statusline showing the current account and quota](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/statusline.svg)

When you want every account at a glance, `claude-roster accounts` prints the full quota and health
table side by side:

![claude-roster accounts and quota table](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/limits.svg)

## What it is

Claude Code enforces 5-hour and 7-day limits per subscription. If you own several Pro / Max /
Ultra subscriptions, `claude-roster` lets one long-running session continue seamlessly on another
of your subscriptions when the current one hits a quota window or reports a subscription error.

- **Use it when** you own two or more Claude subscriptions, hit 5h/7d limits, and want official
  OAuth, per-account isolation, and optional per-account exit proxies.
- **Don't use it** for a single account, shared accounts, or API-key/third-party relay endpoints.

## Install

Requires **Node.js >= 18** and an existing official `claude` installation. Zero runtime dependencies.

```bash
npm install -g claude-roster
# or run without installing globally
npx -y claude-roster@latest
```

Optional shell completion (subcommands, flags, and dynamic account names):

```bash
eval "$(claude-roster completion bash)"   # add to ~/.bashrc
eval "$(claude-roster completion zsh)"    # add to ~/.zshrc (runs compinit if needed)
```

## Quick start

```bash
claude-roster login              # official OAuth; prints URL, no browser popup
claude-roster login              # repeat for each of your subscriptions
claude-roster accounts           # inspect quota, reset times, and health
claude-roster                    # start; picks the account with the most headroom
```

If you run behind an HTTP/SOCKS proxy (or want dedicated exit IPs per account):

```bash
claude-roster proxy set http://127.0.0.1:7890            # default proxy
claude-roster proxy set alice socks5h://127.0.0.1:1080   # dedicated proxy for alice
claude-roster doctor --fix                               # verify proxies, auth, and hooks
```

Each login is added automatically and named after the email prefix (`alice@example.com` becomes
`alice`). All accounts sit in one flat pool — there is no primary or backup role. On interactive
TTYs with no accounts yet, running `claude-roster` prompts to run `login` right away.

## Usage

```bash
claude-roster [--account NAME] [claude args...]  # new session; fails over automatically
claude-roster --resume <id|path>                 # resume a specific session
claude-roster --resume-last                      # resume the last roster session
claude-roster --resume                           # native session picker (all accounts)
```

`--account alice` only chooses the starting account; automatic failover still applies (and if the
requested account is cooling down, on hold, or has a billing error, `claude-roster` prints why and
falls back to a healthy account).

<details>
<summary>All CLI commands</summary>

```bash
# Account lifecycle & proxies
claude-roster login [--browser]                          # sign in; named after email prefix
claude-roster login <name>                               # re-authenticate an existing account
claude-roster rename <name> <new>                        # migrate dir, Keychain, state, usage, sessions, proxy
claude-roster remove <name>                              # remove an account and its local state/credentials
claude-roster proxy [set|clear ...] [--json]             # default or per-account exit proxy (passwords redacted)

# Quota, health & diagnostics
claude-roster accounts [--cached] [--brief] [--json]     # quota, reset, cooldown, suspended/billing/on-hold/re-login status
claude-roster limits [--cached] [--json]                 # quota table alias
claude-roster status [--brief] [--cached]                # compact one-line status
claude-roster usage [--in-use] [--account NAME] [--json] # refresh OAuth usage (--json exits 0 with per-account status/error)
claude-roster dashboard [--once] [--interval 5] [--json] # live terminal quota dashboard
claude-roster stats [--days 7] [--account NAME] [--json] # local transcript token telemetry
claude-roster doctor [--fix] [--json]                    # verify proxies, credentials, billing/hold state, hooks
claude-roster log [-n N] [--json]                        # recent switch & selection events

# Sessions & shell integration
claude-roster sessions [-n N] [--all] [--cwd PATH] [--json]
claude-roster panes [--all] [--json]                     # tmux Claude panes -> transcripts
claude-roster adopt <id|jsonl> [--account NAME]          # import an existing transcript
claude-roster sync [--account NAME]                      # refresh cross-account /resume hard links
claude-roster prepare [cwd]                              # pre-trust & onboarding for all accounts
claude-roster session install|remove [--config DIR]      # add /roster* commands to any Claude config dir
claude-roster completion bash|zsh                        # print shell completion script
```

Every subcommand supports `--help` / `-h`. Run `claude-roster help --all` for the full reference.

</details>

## In-session commands

Inside a roster-started session, these are answered locally by a `UserPromptSubmit` hook and spend
**zero model tokens**:

```
/roster                 accounts, plan, 5h/7d, reset
/roster accounts        all accounts, quota, and health
/roster switch <name>   continue this conversation on <name> (warns if target is on hold / billing)
/roster proxy           show default and per-account proxies (passwords redacted)
```

Advanced commands are kept out of the default surface: `/roster help --all` lists the rest
(`usage`, `dashboard`, `stats`, `login`, `doctor`, `fix`).

## How switching works

![automatic account switch](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/switch.svg)

- **Hook-driven failover**: `StopFailure` (rate limit, billing, org permission, auth) and limit
  notifications mark the account unavailable, start the next healthy account, and resume the exact
  transcript with `--resume <path>`.
- **Headless `-p` & transcript fallback**: when a headless run exits after a `403` past-due
  billing error or rate limit without firing `StopFailure`, the supervisor inspects only the bytes
  appended by that child process to the transcript, persists the error, and fails over cleanly.
- **Zero-dependency PTY observer + usage watchdog**: on macOS and Linux interactive TTYs, a
  lightweight `script`-based observer watches for silent modal limit dialogs (e.g. *"You've hit
  your 5-hour limit"*) and double-confirms via the API or idle-pause check before switching
  (`CLAUDE_ROSTER_PTY=0` to disable), backed up by an async 2-minute usage watchdog.
- **Persistent account health**: `account_disabled`/`account_suspended` (`suspended`), `403`
  billing past-due (`billing`), `account_on_hold` (`on_hold`), and revoked tokens (`relogin`) are
  persisted and skipped automatically during selection — and `suspended`/`billing` errors are not
  erased by a `200` `/api/oauth/usage` response until you re-login or complete a clean turn.
- **Clean continuation**: a resumed turn sends one short `Continue` prompt while keeping the
  recovery instruction in the system prompt, and displays a one-time switch notice via
  `SessionStart` (`CLAUDE_ROSTER_AUTO_CONTINUE=0` disables auto-continue).
- **Flag & trust replay**: run-shaping flags (`--permission-mode`, `--dangerously-skip-permissions`,
  `--model`, `--settings`, `--add-dir`, `--mcp-config`, `--allowedTools`, etc.) and trust /
  onboarding / bypass state carry over to the next account automatically.

## Why claude-roster

- **Waits for a clean turn boundary** — never cuts an answer in half.
- **Exact transcript continuity** — resumes the original `.jsonl` file, not a copied history.
- **One unified `/resume` list** — sessions across all accounts (and `~/.claude-official`) are
  hard-linked into the launching account's project directory before `claude` starts, while `memory/`
  stays isolated per account.
- **Health & billing aware** — classifies `suspended` (disabled/banned), `billing` (403 past-due),
  `on_hold`, `relogin`, and `cooldown` consistently across `accounts`, `usage --json`, `dashboard`,
  `doctor --json`, and account selection.
- **Strict token & proxy hygiene** — strips inherited `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, and `ANTHROPIC_CUSTOM_HEADERS` so official OAuth tokens never leak to a
  third-party relay; redacts proxy passwords in CLI and JSON output; passes OAuth tokens to `curl`
  only via short-lived `0600` files.
- **Durable hooks** — mirrors the entrypoint, hooks, statusline, and `src/*.mjs` into
  `~/.claude-roster/runtime/`, so `npx` cache cleanups or Node upgrades never break failover.
- **Zero runtime dependencies** — pure Node.js >= 18 ESM with 14 acyclic modules, static graph
  checks, and 47 automated CLI tests.

## How it compares

| Capability | claude-roster | claude-pool (npm) | claude-swap | account-cluster | account-switcher |
|---|---|---|---|---|---|
| Switch trigger | hook + PTY observer + transcript + watchdog | CLI exit/message + respawn | thresholds / polling | rate_limit notification | manual |
| Session continuity | exact transcript path | copies transcript | shared history | `--resume` | per-account command |
| Trust / onboarding | auto-copy + `prepare` | transcript only | shared config | shared config (implicit) | shared config |
| Account isolation | full `CLAUDE_CONFIG_DIR` | `~/.claude-<account>` | per-account creds; shared history | shared `~/.claude`; Keychain snapshots | token isolated; shared config |
| Multi-session quota | lowest usage + sharing | priority only | strategies / parallel | — | per-account |
| Health / billing detection | `suspended` / `billing` / `on_hold` / `relogin` + `doctor --json` | — | — | — | — |
| Per-account proxy | first-class `proxy set <account> <url>` | — | — | — | — |
| Adopt existing sessions | `sessions` / `panes` / `adopt` | — | — | — | — |
| Usage source | official API + statusline cache | spawns `claude` usage | API / polling / headers | API | statusline cache |
| Install / runtime | npm, Node >= 18, zero dependencies | npm | pipx / Python | install.sh + Python + Node + cron | Go binary |
| Platforms | macOS / Linux; Windows untested | macOS / Linux / Windows | macOS / Linux / Windows | macOS | macOS / Linux / Windows |

The `claude-pool` column refers to a separate npm package by another author.

Where other tools may fit better:

- `claude-swap`: more switch strategies, per-model thresholds, Windows support, and a menu bar app.
- `claude-code-account-switcher`: single Go binary with no Node runtime and Windows support.
- Native Claude Code: zero install and `autoContinueAtUsageLimit` can wait out a single account's
  reset; `claude-roster` is for continuing on another of your subscriptions instead of waiting.

References: [claude-pool](https://github.com/Kbastwad19/claude-pool),
[claude-swap](https://github.com/realiti4/claude-swap),
[claude-code-account-cluster](https://github.com/GAMZAMANDU/claude-code-account-cluster),
[claude-code-account-switcher](https://github.com/claude-code-tools/claude-code-account-switcher).

## State, footprint, and security

- **State directory**: `~/.claude-roster/` (`accounts/<name>/`, `runtime/`, `config.json`, usage
  cache, logs). Override with `CLAUDE_ROSTER_ROOT`.
- **Zero global intrusion**: never modifies `~/.claude` or replaces the `claude` binary.
  `session install` is the only opt-in that writes slash commands/hooks into another config dir.
- **Credentials**: macOS keeps tokens in Login Keychain (keeping both `Claude Code-<hash>` and the
  legacy `Claude Code-credentials-<hash>` service in sync via `security -i` stdin, with `-X`
  fallback above ~1.9 KB); Linux uses `accounts/<name>/.credentials.json`. A `0600` fallback copy in
  `accounts/<name>/.claude-roster-oauth.json` protects rotated refresh tokens against write errors.
- **Uninstall**: `npm rm -g claude-roster`; run `claude-roster session remove` first if used;
  delete `~/.claude-roster` to remove local state.
- **Security model & vulnerability reporting**: see [SECURITY.md](SECURITY.md).

<details>
<summary>Configuration (environment variables)</summary>

| Variable | Meaning |
|---|---|
| `CLAUDE_ROSTER_ROOT` | state directory (default `~/.claude-roster`) |
| `CLAUDE_ROSTER_CLAUDE_BIN` | Claude Code binary (default `claude`) |
| `CLAUDE_ROSTER_PROXY` | default HTTP/SOCKS proxy (or use `claude-roster proxy set`) |
| `CLAUDE_ROSTER_THRESHOLD` | 5h switch-away line (default `100`; e.g. set to `90` to switch early) |
| `CLAUDE_ROSTER_WEEKLY_THRESHOLD` | 7d switch-away line (default `100`; e.g. set to `90` to switch early) |
| `CLAUDE_ROSTER_STRATEGY` | `best` / `priority` / `weekly-first` |
| `CLAUDE_ROSTER_LANG` | `en` / `zh` |
| `CLAUDE_ROSTER_PTY` | `0` disables the interactive PTY limit-dialog observer |
| `CLAUDE_ROSTER_WATCHDOG_MS` | async usage watchdog interval in ms (default `120000`) |
| `CLAUDE_ROSTER_AUTO_CONTINUE` | `0` does not auto-send `Continue` after a switch |
| `CLAUDE_ROSTER_COPY_BYPASS` | `0` keeps bypass permission state per account |
| `CLAUDE_ROSTER_DEBUG` | `1` prints OAuth-refresh diagnostics (proxy passwords redacted) |
| `CLAUDE_ROSTER_PI_BIN` | `pi` binary used by `claude-roster pi` |

</details>

<details>
<summary>Architecture (14 zero-dependency ESM modules)</summary>

Zero runtime dependencies: only Node.js built-ins, ESM throughout. `claude-roster.mjs` is a 113-line
entrypoint that dispatches into 14 modules under `src/` (acyclic dependency graph verified by
`npm run check`, mirrored into `~/.claude-roster/runtime/` so hooks survive `npx` cleanups):

| Module | Responsibility |
|---|---|
| `env.mjs` | paths, env normalization, atomic JSON I/O, locks, logging, formatting |
| `state.mjs` | account registry, metadata cache, cooldowns, cross-host leases |
| `config.mjs` | proxy config & redaction, `runtime/` mirroring, PTY observer helpers, process spawning |
| `oauth.mjs` | credential storage (Keychain / file), token refresh, auth-error classification, curl |
| `usage.mjs` | usage cache math, API polling, account ranking, login finalization |
| `hooks.mjs` | auth inspection, hook/statusline install, onboarding/trust prep |
| `sessions.mjs` | cross-account hard links, transcripts, last-session pointers, tmux panes |
| `session-hook.mjs` | in-session `/roster` commands (0 model tokens) |
| `supervisor.mjs` | failover supervisor: hooks, transcript fallback, PTY observer, watchdog, auto-continue |
| `cmd-accounts.mjs` | `login`, `accounts`, `status`, `usage`, `rename`, `remove`, `dashboard` |
| `cmd-sessions.mjs` | `sessions`, `panes`, `adopt`, `sync`, `prepare`, `session`, `stats` |
| `cmd-ops.mjs` | `proxy`, `doctor`, `log` |
| `cmd-pi.mjs` | `pi` launcher |
| `help.mjs` | bilingual help and `completion bash\|zsh` |

</details>

<details>
<summary>Using the pool with pi (optional)</summary>

```bash
claude-roster pi --model claude-opus-5-5
claude-roster pi --account alice [pi args...]
```

`claude-roster pi` picks the account with the most remaining quota, refreshes its OAuth token,
strips inherited third-party `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`, and launches `pi` with
`ANTHROPIC_AUTH_TOKEN` plus `--provider anthropic`. If `pi` exits non-zero with a rate/usage-limit
message, that account is put on cooldown and the next account launches with `--continue`.

**Provider limitation (verified with pi 0.87.1):** Anthropic may return
`403 oauth_not_allowed_for_organization` or `429 rate_limit_error` for non-Claude-Code harnesses
depending on your organization/account settings. Use only accounts you own. Override the binary
with `CLAUDE_ROSTER_PI_BIN`.

</details>

## Scope and disclaimer

`claude-roster` is an **account manager** for people who own more than one subscription. It
selects which account carries a session and, at a clean turn boundary, can continue the same
session on another account you own when the current one reports a limit. It does not create
accounts, share credentials, extend any subscription's limits, or modify Claude Code.

- Use only accounts **you own**. Sharing an account with other people is not supported.
- Anthropic's terms of service apply to every account you add. Review them before use; rotating a
  session across subscriptions may still be subject to those terms.
- The project is not affiliated with, endorsed by, or supported by Anthropic.
- The usage endpoint it reads is undocumented and may change without notice, and it only works
  for `claude.ai` OAuth accounts. Team/Enterprise accounts are accepted for session switching,
  but quota may stay unknown.

## Limitations

- The usage endpoint is undocumented and may rate-limit; cached values are used instead.
- Per-model limits (e.g. Opus weekly) are not visible to the statusline; failover still reacts to
  limit errors with escalating backoff.
- Windows failover uses native absolute paths but is not CI-tested; `panes`/tmux is Unix-only.
- Trust, onboarding, and bypass settings are copied between accounts (`CLAUDE_ROSTER_COPY_BYPASS=0`
  to keep bypass state separate).

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm run check && npm test`.

MIT © claude-roster contributors

---

## 中文速览

- **安装**：`npm i -g claude-roster` 或 `npx -y claude-roster@latest`（Node >= 18，零第三方依赖）；可选开启补全：`eval "$(claude-roster completion zsh)"` / `bash`。
- **登录与管理**：运行 `claude-roster login` 走官方 OAuth（打印 URL 不自动弹浏览器），自动按邮箱前缀命名；支持 `rename` / `remove` 与每账号独立代理 `proxy set <账号> <url>`（输出自动脱敏密码）。
- **自动切换与健康识别**：运行 `claude-roster` 自动选剩余额度最高的账号，额度用尽或遇到疑似封禁（`suspended`）/ 403 订阅欠费（`billing`）/ 停用（`on_hold`）/ 登录失效（`relogin`）时自动跳过并按原 transcript 续接；`accounts --json` / `usage --json` / `doctor --json` 统一输出结构化状态。
- **会话内命令（0 token）**：`/roster`、`/roster accounts`、`/roster proxy`、`/roster switch <账号>`，完整列表见 `/roster help --all`。
- **安全边界**：纯 L2 官方二进制监督，子进程自动剥离第三方 `ANTHROPIC_BASE_URL` / API Key，绝不经由中转站；详见 [SECURITY.md](SECURITY.md) 与 [CHANGELOG.md](CHANGELOG.md)。
- **声明**：本工具仅用于在**你自己拥有的多个官方订阅**之间轮换管理，不解除额度限制、不修改 Claude Code。
