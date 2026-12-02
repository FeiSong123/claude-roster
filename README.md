# claude-roster

[![npm version](https://img.shields.io/npm/v/claude-roster)](https://www.npmjs.com/package/claude-roster)
[![license](https://img.shields.io/npm/l/claude-roster)](LICENSE)
[![node](https://img.shields.io/node/v/claude-roster)](https://nodejs.org)

Multi-account supervisor for **Claude Code official subscriptions**. It calls your existing
`claude` binary, gives each account its own `CLAUDE_CONFIG_DIR`, picks the account with the most
remaining quota, and switches at a turn boundary by resuming the exact transcript. It does **not**
patch, replace, or redistribute Claude Code.

The statusline always shows which account is carrying the conversation and how much of both
quota windows is left:

![statusline showing the current account and quota](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/statusline.svg)

When you want the whole pool, `claude-roster accounts` prints the same numbers for every account:

![claude-roster limits table](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/limits.svg)

## What it is

Claude Code enforces 5-hour and 7-day limits per subscription. If you own several Pro / Max /
Ultra subscriptions, `claude-roster` lets one long-running session move between them instead of
stopping at a limit screen.

**Use it when** you have two or more of your own subscriptions, hit 5h/7d limits, and want official
OAuth plus per-account isolation. **Don't use it** for a single account, shared accounts, or
API-key/third-party endpoints.

## Install

```bash
npx -y claude-roster@latest
# or
npm install -g claude-roster
```

## Quick start

```bash
claude-roster login              # official OAuth; prints URL, no browser popup
claude-roster login              # repeat for each of your subscriptions
claude-roster                    # start; uses whichever account has quota
```

Each login is added automatically and named after the email prefix (`alice@example.com` becomes
`alice`). All accounts sit in one flat pool; there is no primary or backup role. The supervisor
picks the account with the most remaining quota. `prepare` is optional: it pre-trusts the current
project so the first switch does not stop on a “trust this folder” prompt.

## Usage

```bash
claude-roster [--account NAME] [claude args...]  # new session; fails over automatically
claude-roster --resume <id|path>                 # resume a session
claude-roster --resume-last                      # resume the last roster session
claude-roster --resume                           # current account's session picker
```

`--account alice` only chooses the starting account; automatic failover still applies.

<details>
<summary>All commands</summary>

```bash
claude-roster login [--browser]       # sign in; named after the email prefix
claude-roster login <name>            # re-authenticate an existing account
claude-roster accounts                # accounts, quota, cooldown
claude-roster accounts --brief        # names and emails only
claude-roster status [--brief]        # legacy one-line status
claude-roster usage [--in-use] [--account NAME]
claude-roster dashboard [--once] [--interval 5]
claude-roster stats [--days 7]
claude-roster sessions | panes | adopt <id|jsonl>
claude-roster prepare [cwd]           # pre-trust for all accounts
claude-roster session install [--config DIR]
claude-roster doctor [--fix]
claude-roster log [-n N]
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

## How switching works

![automatic account switch](https://raw.githubusercontent.com/FeiSong123/claude-roster/main/docs/switch.svg)

- `StopFailure` / `Notification rate_limit` marks the account on cooldown, starts the next
  account, and resumes the same transcript with `--resume <path>`.
- The interrupted turn gets one clearly marked `[claude-roster]` continuation note. It is not
  duplicated on later failovers; set `CLAUDE_ROSTER_AUTO_CONTINUE=0` to resume without it.
- `Stop` with 5h/7d usage above the thresholds switches at a clean turn boundary.
- Trust / onboarding / bypass state is copied to the next account, so the switch does not stop
  on a prompt.
- Usage comes from `api.anthropic.com/api/oauth/usage`; expired access tokens are refreshed and
  the rotated refresh token is written back.

## Why claude-roster is better

- **Switches at a clean turn boundary** — the current answer is never cut in half.
- **Exact transcript continuity** — resumes the original file, not a copied history.
- **No prompt after switching** — trust / onboarding / bypass state is carried over.
- **Quota-aware** — ranks accounts by remaining 5h/7d quota and shares one account across sessions.
- **Adopts existing sessions** — `sessions`, `panes`, `adopt`, `--resume-last`.
- **No patching or wrapper** — uses your existing `claude`; global `~/.claude` stays untouched.
- **Durable hooks** — hook/statusline/entry scripts live in a stable `runtime/` directory, so npx
  cache cleanup or a Node upgrade does not silently disable failover.
- **Zero-turn in-session commands** — `/roster ...` is answered by a hook, not the model.
- **One Node runtime** — macOS/Linux, no Python, no Go binary, no daemon.

## How it compares

| Capability | claude-roster | claude-pool (npm) | claude-swap | account-cluster | account-switcher |
|---|---|---|---|---|---|
| Switch trigger | hook-driven, turn boundary | CLI exit/message + respawn | thresholds / polling | rate_limit notification | manual |
| Session continuity | exact transcript path | copies transcript | shared history | `--resume` | per-account command |
| Trust/onboarding after switch | auto-copy + `prepare` | transcript only | shared config | — | shared config |
| Account isolation | full `CLAUDE_CONFIG_DIR` | `~/.claude-<account>` | shared `~/.claude` | Keychain | token isolated |
| Multi-session quota | lowest usage + sharing | priority only | strategies / parallel | — | per-account |
| Adopt existing sessions | `sessions` / `panes` / `adopt` | — | — | — | — |
| Usage source | official API + statusline cache | spawns `claude` usage | polling / API | API | statusline cache |
| Install / runtime | npm, Node >= 18 | npm | pipx / Python | install.sh | Go binary |
| Platforms | macOS / Linux; Windows untested | macOS / Linux / Windows | macOS / Linux / Windows | macOS | macOS / Linux / Windows |

The `claude-pool` column refers to a separate npm package by another author.

Where other tools are better:

- `claude-pool` (npm): more turnkey first-run flow and a larger community.
- `claude-swap`: more switch strategies and parallel-session features.
- `claude-code-account-switcher`: single Go binary, no runtime, Windows support.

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
- Uninstall: `npm rm -g claude-roster`; run `claude-roster session remove` first if used; delete
  `~/.claude-roster` to remove account state.

<details>
<summary>Configuration</summary>

| Variable | Meaning |
|---|---|
| `CLAUDE_ROSTER_ROOT` | state directory (default `~/.claude-roster`) |
| `CLAUDE_ROSTER_CLAUDE_BIN` | Claude Code binary (default `claude`) |
| `CLAUDE_ROSTER_THRESHOLD` | 5h switch-away line (default 90) |
| `CLAUDE_ROSTER_WEEKLY_THRESHOLD` | 7d switch-away line (default 90) |
| `CLAUDE_ROSTER_STRATEGY` | `best` / `priority` / `weekly-first` |
| `CLAUDE_ROSTER_LANG` | `en` / `zh` |
| `CLAUDE_ROSTER_AUTO_CONTINUE` | `0` resumes without the automatic continue note |
| `CLAUDE_ROSTER_DEBUG` | `1` prints OAuth-refresh diagnostics |

</details>

## Scope and disclaimer

`claude-roster` is an **account manager**, not a limit bypass. It makes your own subscriptions
easier to use by rotating a session between them when one hits its 5-hour or weekly window, so you
spend less time waiting at a limit screen. It does not create, share, extend, or circumvent
subscription limits, and it does not modify Claude Code.

- Use only accounts **you own**. Sharing an account with other people is not supported.
- Anthropic's terms of service apply to every account you add. You are responsible for complying
  with them.
- The project is not affiliated with, endorsed by, or supported by Anthropic.
- The usage endpoint it reads is undocumented and may change without notice.

## Limitations

- The usage endpoint is undocumented and may rate-limit; cached values are used instead.
- Per-model limits (e.g. Opus weekly) are not visible to the statusline; failover still reacts to
  limit errors.
- Windows core is implemented but not CI-tested; `panes`/tmux is Unix-only.
- Automatic switching depends on the limit events Claude Code emits; a silent stall is handled at
  the next turn boundary, not instantly.

## License

MIT

---

## 中文速览

- 安装：`npm i -g claude-roster`，或 `npx -y claude-roster@latest`
- 直接 `login` 跑官方 OAuth（打印 URL，不自动弹浏览器），账号自动用邮箱前缀命名
- 有几个订阅就 `login` 几次；账号是扁平池，没有主号/备用号
- `claude-roster` 新会话并自动切换；`--account alice` 指定起始账号
- `claude-roster --resume <id|路径>` 续会话；`accounts` 列出账号
- 会话内：`/roster status`、`/roster limits`、`/roster usage`、`/roster switch <账号>`
- 声明：本工具是账号管理器，不是解除额度限制的手段，只在你自己的订阅之间轮换
