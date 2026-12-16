# claude-roster

[![CI](https://github.com/FeiSong123/claude-roster/actions/workflows/ci.yml/badge.svg)](https://github.com/FeiSong123/claude-roster/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/claude-roster)](https://www.npmjs.com/package/claude-roster)
[![license](https://img.shields.io/npm/l/claude-roster)](LICENSE)
[![node](https://img.shields.io/node/v/claude-roster)](https://nodejs.org)

Multi-account supervisor for **Claude Code official subscriptions**. It calls your existing
`claude` binary, gives each account its own `CLAUDE_CONFIG_DIR`, picks the account with the most
remaining quota, and switches at a turn boundary by resuming the exact transcript. It does **not**
patch, replace, or redistribute Claude Code.

The statusline always shows which account is carrying the conversation and how much of both
quota windows is used:

![statusline showing the current account and quota](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/statusline.svg)

When you want every account, `claude-roster accounts` prints the same numbers side by side:

![claude-roster limits table](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/limits.svg)

## What it is

Claude Code enforces 5-hour and 7-day limits per subscription. If you own several Pro / Max /
Ultra subscriptions, `claude-roster` lets one long-running session continue on another of your
subscriptions when the current one reaches its limit.

**Use it when** you have two or more of your own subscriptions, hit 5h/7d limits, and want official
OAuth plus per-account isolation. **Don't use it** for a single account, shared accounts, or
API-key/third-party endpoints.

## Install

```bash
npx -y claude-roster@latest
# or
npm install -g claude-roster
```

Shell completion (optional):

```bash
eval "$(claude-roster completion bash)"   # add to ~/.bashrc
eval "$(claude-roster completion zsh)"    # add to ~/.zshrc (runs compinit if needed)
```

Completes subcommands, common flags, and your account names.

## Quick start

```bash
claude-roster login              # official OAuth; prints URL, no browser popup
claude-roster login              # repeat for each of your subscriptions
claude-roster                    # start; uses whichever account has quota
```

Each login is added automatically and named after the email prefix (`alice@example.com` becomes
`alice`). All accounts sit in one flat pool; there is no primary or backup role. The supervisor
picks the account with the most remaining quota. Trust and onboarding are carried over when a
session switches, so the next account does not stop on a “trust this folder” prompt.

## Usage

```bash
claude-roster [--account NAME] [claude args...]  # new session; fails over automatically
claude-roster --resume <id|path>                 # resume a session
claude-roster --resume-last                      # resume the last roster session
claude-roster --resume                           # session picker (all accounts)
```

`--account alice` only chooses the starting account; automatic failover still applies.

<details>
<summary>All commands</summary>

```bash
claude-roster login [--browser]       # sign in; named after the email prefix
claude-roster login <name>            # re-authenticate an existing account
claude-roster rename <name> <new>     # rename an account (migrates dir, Keychain, state, usage, sessions, proxy)
claude-roster remove <name>           # remove an account and its local state/credentials
claude-roster accounts [--cached] [--json]   # accounts, quota, cooldown, on-hold/re-login status
claude-roster accounts --brief               # names, emails, plan
claude-roster proxy [set|clear ...]   # default or per-account exit proxy
claude-roster status [--brief]        # legacy one-line status
claude-roster usage [--in-use] [--account NAME] [--json]  # --json reports per-account ok/error without exiting 1
claude-roster dashboard [--once] [--interval 5]
claude-roster stats [--days 7]
claude-roster sessions | panes [--all] | adopt <id|jsonl>
                                      # panes: current project's roster panes
claude-roster sync [--account NAME]  # refresh cross-account /resume links now
claude-roster prepare [cwd]           # pre-trust for all accounts
claude-roster session install [--config DIR]
claude-roster doctor [--fix]
claude-roster log [-n N]
claude-roster completion bash|zsh     # print a shell completion script
```

</details>

## In-session commands

Inside a roster-started session, these are answered locally by a `UserPromptSubmit` hook and do
not spend a model turn:

```
/roster                 accounts, plan, 5h/7d, reset
/roster accounts        all accounts and quota
/roster switch <name>   continue this conversation on <name>
```

Advanced commands are deliberately not in the default surface: `/roster help --all` lists the
rest (`usage`, `dashboard`, `stats`, `login`, `doctor`, `fix`), and so does
`claude-roster help --all` on the CLI.

## Using the pool with pi

```bash
claude-roster pi --model claude-opus-5-5
claude-roster pi --account alice [pi args...]
```

`claude-roster pi` picks the account with the most remaining quota, refreshes its OAuth token,
and launches `pi` with `ANTHROPIC_AUTH_TOKEN` (Bearer) plus `--provider anthropic` by default.
`--account NAME` only chooses the starting account. If `pi` exits non-zero with a rate/usage-limit
message, that account is put on cooldown and the next account is launched with `--continue`
(unless `--print`/`--mode` or an explicit session selector was used).

This is a launcher, not a Claude Code hook integration: `pi` does not emit `StopFailure`/`Stop`
events, so switching happens when the `pi` process restarts, not mid-turn.

**Current provider limitation (verified 2026-12-03, pi 0.87.1):** Anthropic treats subscription
OAuth used by non-Claude-Code clients as third-party harness usage. In testing, these tokens
returned `403 oauth_not_allowed_for_organization` or `429 rate_limit_error` from `pi`, even though
the same account works in Claude Code. If your organization or account allows third-party harness
usage (or extra usage is enabled), the launcher will work; otherwise use `pi`'s own `/login` or an
API key. Use only accounts you own.

`CLAUDE_ROSTER_PI_BIN` overrides the `pi` binary path.

## How switching works

![automatic account switch](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/switch.svg)

- `StopFailure` (rate limit, billing, auth) and limit notifications mark the account on
  cooldown, start the next account, and resume the same transcript with `--resume <path>`.
- On macOS and Linux interactive TTYs, a lightweight zero-dependency PTY observer (`script`)
  also watches for silent Claude Code modal limit dialogs (such as *"You've hit your 5-hour limit"*)
  and double-confirms via the API or idle-pause check before switching (disable with
  `CLAUDE_ROSTER_PTY=0`), backed up by an async 2-minute usage watchdog.
- A resumed turn gets one short `Continue` prompt; the detailed "check what already happened"
  instruction is appended to the system prompt, not shown in the transcript. The account switch
  appears as a one-time system notice above the input via the `SessionStart` hook. Set
  `CLAUDE_ROSTER_AUTO_CONTINUE=0` to resume without automatically sending `Continue` (the switch
  notice still appears).
- `Stop` with 5h/7d usage above the thresholds switches at a clean turn boundary.
- Run-shaping flags are replayed on the resumed process: `--permission-mode`,
  `--dangerously-skip-permissions`, `--model`, `--settings`, `--add-dir`, `--mcp-config`,
  `--allowedTools`, and similar. The original positional prompt is not replayed.
- Trust / onboarding / bypass state is copied to the next account, so the switch does not stop
  on a prompt.
- Usage comes from `api.anthropic.com/api/oauth/usage`; expired access tokens are refreshed and
  the rotated refresh token is written back.

## Why claude-roster is better

- **Waits for a clean turn boundary** — it does not cut the current answer in half.
- **Exact transcript continuity** — resumes the original file, not a copied history.
- **One resume list** — sessions created under any account (and `~/.claude-official`) are
  hard-linked into the launching account's project directory before `claude` starts, so the
  native `/resume` picker shows them all; resuming appends to the same transcript. `memory/`
  stays per account.
- **Trust carried over** — onboarding, trusted folders, and bypass state follow the switch.
- **Quota-aware** — ranks accounts by remaining 5h/7d quota and shares one account across sessions.
- **Adopts existing sessions** — `sessions`, `panes`, `adopt`, `--resume-last`.
- **No binary patching or replacement** — it supervises your existing `claude`; global `~/.claude` stays untouched.
- **Durable hooks** — hook/statusline/entry scripts live in a stable `runtime/` directory, so npx
  cache cleanup or a Node upgrade does not silently disable failover.
- **Zero-turn in-session commands** — `/roster ...` is answered by a hook, not the model.
- **One Node package** — no Python, Go, proxy, or daemon to install.

## How it compares

| Capability | claude-roster | claude-pool (npm) | claude-swap | account-cluster | account-switcher |
|---|---|---|---|---|---|
| Switch trigger | hook-driven + PTY observer + watchdog | CLI exit/message + respawn | thresholds / polling | rate_limit notification | manual |
| Session continuity | exact transcript path | copies transcript | shared history | `--resume` | per-account command |
| Trust/onboarding after switch | auto-copy + `prepare` | transcript only | shared config | shared config (implicit) | shared config |
| Account isolation | full `CLAUDE_CONFIG_DIR` | `~/.claude-<account>` | per-account credentials; shared config/history | shared `~/.claude`; Keychain snapshots | token isolated; shared config |
| Multi-session quota | lowest usage + sharing | priority only | strategies / parallel | — | per-account |
| Adopt existing sessions | `sessions` / `panes` / `adopt` | — | — | — | — |
| Usage source | official API + statusline cache | spawns `claude` usage | official API / polling / header probes | API | statusline cache |
| Per-account proxy | first-class `proxy set <account> <url>` | — | — | — | — |
| Install / runtime | npm, Node >= 18, zero dependencies | npm | pipx / Python | install.sh + Python + Node + cron | Go binary |
| Platforms | macOS / Linux; Windows untested | macOS / Linux / Windows | macOS / Linux / Windows | macOS | macOS / Linux / Windows |

The `claude-pool` column refers to a separate npm package by another author.

Where other tools are better:

- `claude-pool` (npm): more turnkey first-run wizard; low activity, no community.
- `claude-swap`: more switch strategies, per-model thresholds, parallel sessions, Windows, a menu bar.
- `claude-code-account-switcher`: single Go binary, no runtime, Windows support.
- Native Claude Code: zero install, official support, and `autoContinueAtUsageLimit` can wait out a
  single account's reset; roster is for continuing on another account instead of waiting.

References: [claude-pool](https://github.com/Kbastwad19/claude-pool),
[claude-swap](https://github.com/realiti4/claude-swap),
[claude-code-account-cluster](https://github.com/GAMZAMANDU/claude-code-account-cluster),
[claude-code-account-switcher](https://github.com/claude-code-tools/claude-code-account-switcher).

## State and footprint

- State: `~/.claude-roster/` (`accounts/<name>/`, `runtime/`, usage cache, logs).
  Override with `CLAUDE_ROSTER_ROOT`.
- `runtime/` holds stable hook/statusline/entry copies; hooks survive npx cleanup and Node upgrades.
- No `~/.claude` changes and no binary replacement. `session install` is the only opt-in that
  touches another config directory.
- Credentials: macOS keeps the token in Keychain (both the current `Claude Code-<hash>` and the
  older `Claude Code-credentials-<hash>` service are read and kept in sync); Linux reads the
  account's `.credentials.json`. A 0600 fallback copy is written to
  `accounts/<name>/.claude-roster-oauth.json` so a rotated refresh token survives a credential
  write failure.
- macOS Keychain writes use `security -i` with the value on stdin. A merged credential store over
  roughly 1.9 KB exceeds that command's line limit, so it is written with `-X` in argv instead
  (the same fallback Claude Code uses); the value is briefly visible to local process inspection.
- Uninstall: `npm rm -g claude-roster`; run `claude-roster session remove` first if used; delete
  `~/.claude-roster` to remove account state.
- Security model and vulnerability reporting: see [SECURITY.md](SECURITY.md).

<details>
<summary>Configuration</summary>

| Variable | Meaning |
|---|---|
| `CLAUDE_ROSTER_ROOT` | state directory (default `~/.claude-roster`) |
| `CLAUDE_ROSTER_CLAUDE_BIN` | Claude Code binary (default `claude`) |
| `CLAUDE_ROSTER_PROXY` | default HTTP/SOCKS proxy (or use `claude-roster proxy set`) |
| `CLAUDE_ROSTER_THRESHOLD` | 5h switch-away line (default 100; e.g. set to 90 to switch early) |
| `CLAUDE_ROSTER_WEEKLY_THRESHOLD` | 7d switch-away line (default 100; e.g. set to 90 to switch early) |
| `CLAUDE_ROSTER_STRATEGY` | `best` / `priority` / `weekly-first` |
| `CLAUDE_ROSTER_LANG` | `en` / `zh` |
| `CLAUDE_ROSTER_PTY` | `0` disables the interactive PTY limit-dialog observer |
| `CLAUDE_ROSTER_WATCHDOG_MS` | async usage watchdog interval in ms (default 120000) |
| `CLAUDE_ROSTER_AUTO_CONTINUE` | `0` does not auto-send `Continue` after a switch |
| `CLAUDE_ROSTER_COPY_BYPASS` | `0` keeps bypass permission state per account |
| `CLAUDE_ROSTER_DEBUG` | `1` prints OAuth-refresh diagnostics |
| `CLAUDE_ROSTER_PI_BIN` | `pi` binary used by `claude-roster pi` |

</details>

<details>
<summary>Architecture</summary>

Zero runtime dependencies: only Node.js built-ins, ESM throughout. `claude-roster.mjs` is a thin
entrypoint that parses the subcommand and dispatches into 14 modules under `src/` (acyclic
dependency graph; mirrored into `~/.claude-roster/runtime/` so hooks survive npx cleanups):

| Module | Responsibility |
|---|---|
| `env.mjs` | paths, env normalization, atomic JSON I/O, locks, logging, formatting |
| `state.mjs` | account registry, metadata cache, cooldowns, cross-host leases |
| `config.mjs` | proxy config, `runtime/` mirroring, PTY observer helpers, process spawning |
| `oauth.mjs` | credential storage (Keychain / file), token refresh, login helpers, curl |
| `usage.mjs` | usage cache math, API polling, account ranking, login finalization |
| `hooks.mjs` | auth inspection, hook/statusline install, onboarding/trust prep |
| `sessions.mjs` | cross-account hard links, transcripts, last-session pointers, tmux panes |
| `session-hook.mjs` | in-session `/roster` commands |
| `supervisor.mjs` | failover supervisor: hook watcher, PTY observer, usage watchdog, auto-continue |
| `cmd-accounts.mjs` | `login`, `accounts`, `status`, `usage`, `rename`, `remove`, `dashboard` |
| `cmd-sessions.mjs` | `sessions`, `panes`, `adopt`, `sync`, `prepare`, `session`, `stats` |
| `cmd-ops.mjs` | `proxy`, `doctor`, `log` |
| `cmd-pi.mjs` | `pi` launcher |
| `help.mjs` | bilingual help and `completion bash\|zsh` |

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
  limit errors.
- Windows failover uses native absolute paths but is not CI-tested; `panes`/tmux is Unix-only.
- Automatic switching depends on the limit events Claude Code emits; a silent stall is handled at
  the next turn boundary, not instantly.
- The usage request uses Claude Code's OAuth client id against an undocumented endpoint; it may change.
- Trust, onboarding, and bypass settings are copied between accounts. Do not mix a permissive
  account with a restricted one if you need strict separation.

## License

MIT

---

## 中文速览

- 安装：`npm i -g claude-roster`，或 `npx -y claude-roster@latest`
- 直接 `login` 跑官方 OAuth（打印 URL，不自动弹浏览器），账号自动用邮箱前缀命名
- 有几个订阅就 `login` 几次；账号是扁平池，没有主号/备用号
- `claude-roster` 新会话并自动切换；`--account alice` 指定起始账号
- `claude-roster --resume <id|路径>` 续会话；`accounts` 列出账号
- 会话内：`/roster`、`/roster accounts`、`/roster switch <账号>`；更多用 `/roster help --all`
- 声明：本工具是账号管理器，不是解除额度限制的手段，只在你自己的订阅之间轮换
