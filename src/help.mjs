// Bilingual CLI help, per-subcommand usage screens, and bash/zsh completion scripts.
import { prog, t } from './env.mjs';

export function showSubcommandHelp(cmd) {
  const subHelp = {
    accounts: t(
      `Usage: ${prog} accounts [--cached] [--brief] [--paths] [--json]\n\nList all accounts with plan, 5h/7d quota, reset times, and status.`,
      `用法: ${prog} accounts [--cached] [--brief] [--paths] [--json]\n\n列出所有账号的订阅等级、5h/7d 用量、重置时间与状态。`),
    limits: t(
      `Usage: ${prog} limits [--cached] [--json]\n\nShow the quota table for all configured accounts.`,
      `用法: ${prog} limits [--cached] [--json]\n\n显示全部已配置账号的配额表。`),
    status: t(
      `Usage: ${prog} status [--brief] [--cached]\n\nShow per-account auth status, quota, and cooldown.`,
      `用法: ${prog} status [--brief] [--cached]\n\n显示每个账号的登录状态、用量与冷却信息。`),
    usage: t(
      `Usage: ${prog} usage [--in-use] [--account NAME] [--max-age SEC] [--quiet] [--json]\n\nRefresh usage from Anthropic's OAuth usage endpoint.\nWith --json, per-account failures include an "error" field and the command exits 0.`,
      `用法: ${prog} usage [--in-use] [--account 账号] [--max-age 秒] [--quiet] [--json]\n\n刷新 OAuth 用量缓存；--json 模式下逐账号返回 ok/error 且整条命令退出码为 0。`),
    rename: t(
      `Usage: ${prog} rename <account> <new-name>\n\nRename an account and migrate its profile dir, Keychain, state, usage, session origins, last-session pointers, and proxy binding.`,
      `用法: ${prog} rename <原账号> <新名称>\n\n重命名账号并同步迁移目录、Keychain、state、usage、会话归属、last-session 指针与独立代理配置。`),
    remove: t(
      `Usage: ${prog} remove <account>\n\nRemove an account and delete its local profile, credentials, usage cache, and proxy binding.`,
      `用法: ${prog} remove <账号>\n\n移除账号并清理本地目录、凭证、用量缓存与代理绑定。`),
    rm: t(
      `Usage: ${prog} rm <account>  (alias for remove)`,
      `用法: ${prog} rm <账号>（remove 别名）`),
    dashboard: t(
      `Usage: ${prog} dashboard [--once] [--interval SEC] [--json]\n\nLive terminal quota dashboard backed by local cache.`,
      `用法: ${prog} dashboard [--once] [--interval 秒] [--json]\n\n实时终端配额看板（读取本地缓存）。`),
    stats: t(
      `Usage: ${prog} stats [--days N] [--account NAME] [--json] [--quiet]\n\nAggregate token telemetry from local session transcripts.`,
      `用法: ${prog} stats [--days 天数] [--account 账号] [--json] [--quiet]\n\n按配置目录汇总本地会话的 token 消耗。`),
    sessions: t(
      `Usage: ${prog} sessions [-n N] [--all] [--cwd PATH] [--json]\n\nList recent Claude Code sessions across all accounts for a project.`,
      `用法: ${prog} sessions [-n 数量] [--all] [--cwd 路径] [--json]\n\n列出当前项目在所有账号下的最近会话。`),
    sync: t(
      `Usage: ${prog} sync [--account NAME]\n\nRefresh cross-account session hard links so native /resume sees every session.`,
      `用法: ${prog} sync [--account 账号]\n\n刷新跨账号会话硬链接，让原生 /resume 看到全部会话。`),
    adopt: t(
      `Usage: ${prog} adopt <session-id|jsonl-path> [--account NAME]\n\nCopy an existing transcript into a target account.`,
      `用法: ${prog} adopt <session-id|jsonl路径> [--account 账号]\n\n把已有会话导入到目标账号目录。`),
    panes: t(
      `Usage: ${prog} panes [--all] [--json]\n\nMap running tmux Claude panes to their accounts and transcript files.`,
      `用法: ${prog} panes [--all] [--json]\n\n列出 tmux 中运行的 Claude pane 及其对应的账号与 transcript。`),
    prepare: t(
      `Usage: ${prog} prepare [cwd]\n\nPre-seed project trust, onboarding, and bypass settings across all accounts.`,
      `用法: ${prog} prepare [目录]\n\n为所有账号预置指定目录的 trust、onboarding 与 bypass 状态。`),
    doctor: t(
      `Usage: ${prog} doctor [--fix] [--json]\n\nVerify proxies, accounts, credentials (incl. suspended / billing / on-hold / re-login), and hooks; pass --fix to auto-repair, --json for machine-readable output.`,
      `用法: ${prog} doctor [--fix] [--json]\n\n检查代理、账号、凭证（含封号/欠费/暂停/需重新登录）与 hooks；加 --fix 自动修复，--json 输出机器可读结果。`),
    log: t(
      `Usage: ${prog} log [-n N] [--json]\n\nShow recent switch, cooldown, and selection events.`,
      `用法: ${prog} log [-n 条数] [--json]\n\n查看最近的选号、冷却与切号日志。`),
    session: t(
      `Usage: ${prog} session install|remove [--config DIR]\n\nInstall or remove in-session /roster commands for any Claude Code config dir.`,
      `用法: ${prog} session install|remove [--config 目录]\n\n为任意 Claude Code 配置目录安装或移除会话内 /roster 命令。`),
    completion: t(
      `Usage: ${prog} completion bash|zsh\n\nPrint a shell completion script.\n  bash: eval "$(${prog} completion bash)"   # in ~/.bashrc\n  zsh:  eval "$(${prog} completion zsh)"    # in ~/.zshrc (runs compinit if needed)`,
      `用法: ${prog} completion bash|zsh\n\n输出 shell 补全脚本。\n  bash: eval "$(${prog} completion bash)"   # 写入 ~/.bashrc\n  zsh:  eval "$(${prog} completion zsh)"    # 写入 ~/.zshrc（必要时自动执行 compinit）`),
  };
  console.log(subHelp[cmd] || `Usage: ${prog} ${cmd} [options]`);
  process.exit(0);
}

export function showMainHelp(cmd, argv = process.argv.slice(2)) {
  const showAllHelp = argv.includes('--all');
  const fullHelp = t(`${prog} — multi-account roster for Claude official subscriptions

Start:
  ${prog}                        auto-switch session (default)
  ${prog} --account alice ...     start from a specific account; still fails over
  ${prog} --resume <id|path>     resume a specific session
  ${prog} --resume-last          resume the most recent roster session
  ${prog} --resume               current account's session picker
  ${prog} pi [--account alice] [pi args...]  run pi on the pool (anthropic provider)

Accounts (one flat pool; each name is the email prefix):
  ${prog} login [--browser]      sign in and add the account automatically
  ${prog} login <name>           re-authenticate an existing account
  ${prog} remove <name>          remove an account and its local credentials
  ${prog} rename <name> <new>    rename an account (dir, state, usage, sessions)
  ${prog} accounts               list accounts
  ${prog} proxy [set|clear ...]  configure default or per-account exit proxy
  ${prog} status [--brief]       email / plan / usage / cooldown
  ${prog} limits                 quota table (account / 5h / 7d / reset / state)
  ${prog} dashboard [--once] [--interval 5] [--json]  live quota view
  ${prog} usage [--in-use] [--account NAME] [--quiet] [--json] [--max-age seconds]
  ${prog} usage --in-use --print-accounts
  ${prog} stats [--days 7] [--account NAME] [--json]  token telemetry

Sessions:
  ${prog} sessions [--json] [-n N] [--all] [--cwd PATH]
  ${prog} panes [--json] [--all]  tmux Claude panes -> transcripts
  ${prog} adopt <id|jsonl> [--account NAME]
  ${prog} sync [--account NAME]  refresh session links for the native /resume picker
  ${prog} prepare [cwd]          pre-trust/onboarding for all accounts
  ${prog} session install|remove [--config DIR]  /roster in any Claude session

Diagnostics:
  ${prog} doctor [--fix] [--json] check and repair hooks/statusline/trust
  ${prog} log [-n N] [--json]
  ${prog} completion bash|zsh    print shell completion script

Environment:
  CLAUDE_ROSTER_ACCOUNT=work
  CLAUDE_ROSTER_PROXY=http://127.0.0.1:7890
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=100       5h switch-away line (e.g. 90 to switch early)
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=100 7d switch-away line (defaults to 100)
  CLAUDE_ROSTER_LANG=en|zh
  CLAUDE_ROSTER_PTY=auto|0         0 = disable PTY limit-dialog observer
  CLAUDE_ROSTER_WATCHDOG_MS=120000 usage watchdog interval (ms)
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1  0 = resume without the automatic continue prompt
  CLAUDE_ROSTER_COPY_BYPASS=0|1    0 = do not copy bypass permission state between accounts

Scope: this is an account manager, not a limit bypass. It only rotates among your own
subscriptions and never creates, shares, or extends one. Follow Anthropic's terms.
`, `${prog} — 官方 Claude 多账号池

启动:
  ${prog}                        自动切换启动（默认）
  ${prog} --account alice ...     从指定账号开始，仍会自动 failover
  ${prog} --resume <id|path>     续指定会话
  ${prog} --resume-last          续最近一次 roster 会话（精确 transcript）
  ${prog} --resume               打开当前账号的会话选择器

账号（一个扁平池；账号名就是邮箱前缀）:
  ${prog} login [--browser]      登录并自动添加账号
  ${prog} login <账号名>         重新登录已有账号
  ${prog} remove <账号名>        移除账号并清理本地凭证与状态
  ${prog} rename <账号名> <新名>  重命名账号（目录/状态/用量/会话归属一并迁移）
  ${prog} accounts               列出账号
  ${prog} proxy [set|clear ...]  配置全局默认代理或每账号独立出口代理
  ${prog} status [--brief]       邮箱/订阅/用量/冷却
  ${prog} limits                 配额表（账号/5h/7d/reset/状态）
  ${prog} dashboard [--once] [--interval 5] [--json]  实时配额看板
  ${prog} usage [--in-use] [--account 账号名] [--quiet] [--json] [--max-age 秒]  刷新用量
  ${prog} usage --in-use --print-accounts  只列出在用账号
  ${prog} stats [--days 7] [--account 账号名] [--json]  token 用量统计

会话:
  ${prog} sessions [--json] [-n N] [--all] [--cwd PATH]
  ${prog} panes [--json] [--all]  tmux 中运行中的 Claude → 会话路径
  ${prog} adopt <id|jsonl> [--account 账号名]
  ${prog} sync [--account 账号名]  刷新原生 /resume 列表用的会话链接
  ${prog} prepare [cwd]          预置所有账号的 trust/onboarding（切号不弹窗）

诊断:
  ${prog} doctor [--fix] [--json] 检查并自动修复 hooks/statusline/trust
  ${prog} log [-n N] [--json]
  ${prog} completion bash|zsh    输出 shell 补全脚本

环境变量:
  CLAUDE_ROSTER_ACCOUNT=work          起始账号
  CLAUDE_ROSTER_PROXY=http://...      全局默认代理（也可 claude-roster proxy set）
  CLAUDE_ROSTER_STRATEGY=best|priority|weekly-first
  CLAUDE_ROSTER_THRESHOLD=100          5h 切走阈值（如设 90 可提前切换）
  CLAUDE_ROSTER_WEEKLY_THRESHOLD=100   7d 切走阈值（默认 100）
  CLAUDE_ROSTER_LANG=en|zh             界面语言
  CLAUDE_ROSTER_PTY=auto|0             0 = 关闭 PTY 限额弹窗实时监听
  CLAUDE_ROSTER_WATCHDOG_MS=120000     用量兜底巡检间隔（毫秒）
  CLAUDE_ROSTER_AUTO_CONTINUE=0|1      0 = 自动续会话时不注入继续提示
  CLAUDE_ROSTER_COPY_BYPASS=0|1        0 = 不跨账号复制 bypass 权限状态
  CLAUDE_ROSTER_ROSTER_COLOR=cyan|blue|green|gray|off  /roster block text

声明: 本工具是账号管理器，不是解除额度限制的手段。只在你自己拥有的订阅之间轮换，
不会创建、共享或延长任何订阅；请遵守 Anthropic 的服务条款。
`);
  if (showAllHelp) {
    console.log(fullHelp);
  } else {
    console.log(t(`${prog} — your own Claude subscriptions, one continuous session

  ${prog}                        start; switches accounts when one hits a limit
  ${prog} pi [pi args...]        run pi on the same accounts (Anthropic)
  ${prog} login                  add an account (named after the email prefix)
  ${prog} accounts               accounts, quota, cooldown
  ${prog} --account alice --resume <id|path>   pin an account or resume

In a session: /roster status · /roster switch <name> · /roster help

Advanced commands, flags, and environment: ${prog} help --all
Scope: account manager, not a limit bypass; only your own subscriptions.`, `${prog} — 用你自己的多个订阅，保持一个会话不断

  ${prog}                        启动；额度用尽时自动换账号
  ${prog} pi [pi 参数...]        用同一批账号运行 pi（Anthropic）
  ${prog} login                  添加账号（自动用邮箱前缀命名）
  ${prog} accounts               账号、额度、冷却
  ${prog} --account alice --resume <id|path>   指定账号或续会话

会话内：/roster status · /roster switch <账号> · /roster help

高级命令、参数和环境变量：${prog} help --all
声明：账号管理器，不是解除额度限制；只在你自己的订阅之间轮换。`));
  }
  if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
}

const completionCommands = [
  'login', 'accounts', 'limits', 'status', 'usage', 'proxy', 'remove', 'rm', 'rename',
  'run', 'sync', 'sessions', 'panes', 'adopt', 'doctor', 'prepare', 'dashboard',
  'stats', 'log', 'session', 'pi', 'completion', 'help',
];
const completionFlags = [
  '--account', '--resume', '--resume-last', '--help', '--version', '--json', '--cached', '--brief', '--fix',
];
// `accounts --brief` prints "1. name — email"; keep only the account names.
const accountNamesCmd = `${prog} accounts --brief 2>/dev/null | awk '/^[0-9]+[.] /{print $2}'`;

function bashCompletion() {
  return `# bash completion for ${prog}
# Install: eval "$(${prog} completion bash)"   (e.g. in ~/.bashrc)
#      or: ${prog} completion bash > ~/.local/share/bash-completion/completions/${prog}
_claude_roster_completions() {
  local cur prev sub subidx pos words i
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev=""
  [ "$COMP_CWORD" -gt 0 ] && prev="\${COMP_WORDS[COMP_CWORD-1]}"
  local commands="${completionCommands.join(' ')}"
  local flags="${completionFlags.join(' ')}"
  COMPREPLY=()

  if [ "$prev" = "--account" ]; then
    COMPREPLY=( $(compgen -W "$(${accountNamesCmd})" -- "$cur") )
    return 0
  fi

  sub=""
  subidx=0
  for ((i = 1; i < COMP_CWORD; i++)); do
    case "\${COMP_WORDS[i]}" in
      --account|--resume) ((i++)) ;;
      -*) ;;
      *) sub="\${COMP_WORDS[i]}"; subidx=$i; break ;;
    esac
  done

  if [ -z "$sub" ]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    fi
    return 0
  fi

  pos=$((COMP_CWORD - subidx))
  words=""
  case "$sub" in
    login|remove|rm|rename)
      [ "$pos" -eq 1 ] && words="$(${accountNamesCmd})" ;;
    proxy)
      if [ "$pos" -eq 1 ]; then
        words="set clear show"
      elif [ "$pos" -eq 2 ] && { [ "$prev" = "set" ] || [ "$prev" = "clear" ]; }; then
        words="$(${accountNamesCmd})"
      fi ;;
    session)
      [ "$pos" -eq 1 ] && words="install remove" ;;
    completion)
      [ "$pos" -eq 1 ] && words="bash zsh" ;;
  esac
  [[ "$cur" == -* ]] && words="$flags"
  COMPREPLY=( $(compgen -W "$words" -- "$cur") )
  return 0
}
complete -F _claude_roster_completions ${prog}
`;
}

function zshCompletion() {
  return `#compdef ${prog}
# zsh completion for ${prog}
# Install: eval "$(${prog} completion zsh)"   (e.g. in ~/.zshrc; runs compinit if needed)
#      or: ${prog} completion zsh > "\${fpath[1]}/_${prog}"

_claude_roster_accounts() {
  local -a names
  names=(\${(f)"$(${accountNamesCmd})"})
  (( \${#names} )) && _describe -t accounts 'account' names
}

_claude_roster() {
  local -a commands flags
  commands=(
    'login:sign in and add an account'
    'accounts:list accounts, quota, cooldown'
    'limits:quota table'
    'status:auth, usage, and cooldown'
    'usage:refresh OAuth usage'
    'proxy:default or per-account proxy'
    'remove:remove an account'
    'rm:remove an account (alias)'
    'rename:rename an account'
    'run:start a supervised session'
    'sync:refresh cross-account /resume links'
    'sessions:list recent sessions'
    'panes:tmux Claude panes'
    'adopt:import a transcript into an account'
    'doctor:check and repair setup'
    'prepare:pre-trust a directory for all accounts'
    'dashboard:live quota dashboard'
    'stats:token telemetry'
    'log:recent switch events'
    'session:install/remove in-session /roster'
    'pi:run pi on the account pool'
    'completion:print shell completion script'
    'help:show help'
  )
  flags=(
    '--account:start from a specific account'
    '--resume:resume a session by id or path'
    '--resume-last:resume the last roster session'
    '--help:show help'
    '--version:show version'
    '--json:machine-readable output'
    '--cached:use cached usage only'
    '--brief:compact output'
    '--fix:auto-repair (doctor)'
  )

  if [[ \${words[CURRENT-1]} == --account ]]; then
    _claude_roster_accounts
    return
  fi

  local i sub subidx=0
  for (( i = 2; i < CURRENT; i++ )); do
    case \${words[i]} in
      --account|--resume) (( i++ )) ;;
      -*) ;;
      *) sub=\${words[i]}; subidx=$i; break ;;
    esac
  done

  if [[ -z $sub ]]; then
    if [[ $PREFIX == -* ]]; then
      _describe -t flags 'flag' flags
    else
      _describe -t commands 'command' commands
    fi
    return
  fi

  if [[ $PREFIX == -* ]]; then
    _describe -t flags 'flag' flags
    return
  fi

  local pos=$(( CURRENT - subidx ))
  case $sub in
    login|remove|rm|rename)
      (( pos == 1 )) && _claude_roster_accounts ;;
    proxy)
      if (( pos == 1 )); then
        compadd set clear show
      elif (( pos == 2 )) && [[ \${words[CURRENT-1]} == (set|clear) ]]; then
        _claude_roster_accounts
      fi ;;
    session)
      (( pos == 1 )) && compadd install remove ;;
    completion)
      (( pos == 1 )) && compadd bash zsh ;;
  esac
}

if [ "\${funcstack[1]:-}" = "_claude_roster" ]; then
  _claude_roster "$@"
else
  (( $+functions[compdef] )) || { autoload -Uz compinit && compinit -C; }
  compdef _claude_roster ${prog}
fi
`;
}

export function cmdCompletion(argv = process.argv.slice(3)) {
  const shell = (argv[0] || '').toLowerCase();
  if (shell === 'bash') {
    process.stdout.write(bashCompletion());
  } else if (shell === 'zsh') {
    process.stdout.write(zshCompletion());
  } else {
    console.error(t(
      `${shell ? `Unsupported shell: ${argv[0]}\n` : ''}Usage: ${prog} completion bash|zsh`,
      `${shell ? `不支持的 shell: ${argv[0]}\n` : ''}用法: ${prog} completion bash|zsh`));
    process.exitCode = 1;
  }
}
