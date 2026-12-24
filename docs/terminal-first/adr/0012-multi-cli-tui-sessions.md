# ADR-0012：多 CLI 的 TUI Session（接入 Codex CLI）

- 状态：draft（2026-12-18 盘问确认，评审后 accepted）
- 日期：2026-12-18
- 关联：修订 [ADR-0011](0011-tui-only-remove-sdk.md) 的范围边界（新增第二种 TUI CLI，仍不恢复 SDK / OpenCode Engine）；C1、C5、C11、C13；[CONTEXT.md](../../../CONTEXT.md)、[GLOSSARY.md](../GLOSSARY.md)、[CONSTRAINTS.md](../CONSTRAINTS.md)

## 背景

ADR-0011 删除了上游的 SDK 会话、OpenCode Engine 与 Engine 接口（支持表、conformance suite），本 fork 只剩 TUI Session，且会话语义层从头到尾按 Claude Code CLI 专用实现：

- 启动/resume：`tui-session/tmux.ts` 的 `startCommand` 固定拼 `claude --settings … --session-id|--resume`，`claude-bin.ts`、`claude-env.ts` 解析 `claude` 与 Claude 账号环境；
- 旁路事件：`tui-hooks/settings.ts` 生成 Claude `--settings` 的 hooks JSON，`tui-hooks/{endpoint,events,state,timeline}.ts` 解析 Claude hook payload；
- Transcript：`transcript-reader.ts`、`transcript.ts`、`transcript-probe.ts`、`session-scan.ts` 解析 `~/.claude/projects/<encoded-cwd>/<claudeSessionId>.jsonl` 与 `subagents/agent-*.jsonl`；
- 身份与归属：协议与 TUI 记录存 `claudeSessionId`，活跃持有者读 `~/.claude/sessions/<pid>.json`；
- 外围功能：MCP/plugins/skills/marketplace 配置对话框、Claude 账号、commit message（`claude -p`）、交互命令（`/ship`、`/steward`）都是 Claude 专属。

通用的只有"壳"：tmux + Attach PTY + FIFO/RingBuffer + xterm、TUI 记录/registry/恢复、Shell Terminal、files/git/worktree。

现在要接入 **Codex CLI**（`codex`）作为第二种 TUI CLI。需要在不恢复 SDK/OpenCode Engine 的前提下，确定领域术语、数据模型、适配器边界、首版范围与实施顺序。

## 决策

### 1. 形态：Codex CLI 作为第二种 TUI CLI

- Codex CLI 走**交互式 TUI**：`codex` 在 tmux 里跑，浏览器用 xterm 查看/操作，与 Claude Code CLI 并列。
- **不走** `codex exec --json` / `app-server` 等非 TUI 驱动；那等于恢复 ADR-0011 删除的 SDK 引擎形态。
- TUI Session 仍是唯一的 Session 形态；不存在 Session kind、handoff、composer 或 Engine 区分。

### 2. 领域术语：CLI，不是 Engine

- **CLI**：一个交互式命令行 agent，今天有 **Claude Code CLI**（`claude`）与 **Codex CLI**（`codex`）。一个 Session 固定跑在一个 CLI 上，永不切换。
- **Session** 的定义改为：一条跑在某个 CLI 上、在一个工作目录里的对话；仍是 TUI Session（有记录）或外部终端对话（无记录、只读）两种表现。
- 不使用 `Engine` 指代 CLI，避免与 ADR-0011 删除的 Engine 接口（SDK/OpenCode 适配器）混淆。

### 3. 数据模型与协议

- TUI 记录与 `SessionListItem` 新增持久化字段 `cli: "claude" | "codex"`；旧记录缺失时回填 `claude`。
- `claudeSessionId` 统一改名为 `cliSessionId`（协议、记录、前端，加载旧记录时迁移）；它是 transcript 的会话 ID，含义随 CLI 变化（Claude：UUID；Codex：rollout 的 UUID）。
- Session ID 不变，仍为 `adeck_<id>`（tmux 名与 API 标识）。
- resume / Continue in TUI 永远使用 transcript 自己的 CLI。
- 能力表随 `SessionListItem` 以通用 capability flags 下发（不传引擎名给 UI 做分支）。

### 4. 适配器边界

- 新增 `packages/daemon/src/cli/`：`types.ts`（`CliAdapter` 接口）、`claude.ts`、`codex.ts`。
- `CliAdapter` 覆盖：二进制与版本解析、启动与 resume 参数、hooks 安装与解析、Transcript 路径与读取、活跃/持锁探测、hook payload 到 Session State 的映射、能力表。
- daemon 其余代码与 UI 只读能力表，**不按 CLI 名分支**。
- 不恢复上游的 Engine 接口、支持表与 conformance suite（那些服务于 SDK/OpenCode 的非 TUI 事件流，本 fork 已无此形态）。

### 5. 新建会话与默认值

- New session 启动块增加 CLI 选择（Claude Code / Codex）。
- 全局设置 `sessions.defaultCli`（默认 `claude`）+ Project 覆盖项 `cli`。
- 旧 Project 和旧会话默认 Claude；已存在的会话不切换 CLI。
- 侧栏会话行、标签页与会话 pane 头部显示小的 CLI 标识。

### 6. Codex 首版范围

**supported**：启停/重启、按 ID resume、hooks 驱动的 Session State 与 Needs input、Permission Card、只读 Transcript（文本 + 工具卡；子代理 run 卡视 rollout 数据而定）、标题、外部 Codex 对话的只读列出（见 §7）。

**gap（UI 隐藏并说明原因，后续另开 issue）**：

- Claude 账号切换（Codex 用自己的 `auth.json` / `codex login`）；
- Claude 配置对话框（MCP/plugins/skills/marketplace/skill overrides）；
- commit message 生成（仍是 `claude -p`，标为 Claude-only）；
- 交互命令列表（`/ship`、`/steward`）；
- 图片粘贴（`[Image #N]` 路径是 Claude 专属）；
- context/token 仪表。

### 7. 外部 Codex 对话

- 扫描 `~/.codex/sessions`，把用户自己终端跑的 `codex` 对话列成只读外部行。
- Continue in TUI 以 spike 验证活跃持有者探测（`thread-writer-locks` 或等效手段）为前提；探测不可靠时首版只列只读，不做接管。

### 8. 二进制来源与 hooks 注入

- `codex` 从 `PATH` 解析，保留 `CODEX_UI_CODEX_BIN` 覆盖（与 `claude` 的 `AGENT_DECK_CLAUDE_BIN` 一致）；找不到时报 `codex_missing` 并给安装提示。
- 版本基线按 spike 时真实安装的版本（hooks 需为 stable 特性）。
- hooks 注入优先零侵入（spike 验证 `CODEX_HOME` 隔离 / `-c` 覆盖等每会话方式）。
- **最后手段**：在用户现有 `~/.codex/hooks.json` 中合并一条由环境变量守卫的 hook 命令（仅本服务的 tmux 会话带该环境变量，普通终端 `codex` 直接跳过），并做成可卸载；不得改变用户自己终端 codex 的行为。

### 9. 实施顺序与测试

1. **Spike**（限时，可用本机已有 `codex` 二进制 + `CODEX_UI_CODEX_BIN`）：回答 hooks 每会话注入、hook payload/事件/transport、新会话 ID 发现、`thread-writer-locks` 持有者探测、rollout 到 Part 的映射（含子代理）与标题来源、`PermissionRequest` / needs-input / resume 行为、最低版本与 feature flag。产物一页结论文档（已确认/未知/风险）。
2. **Claude 适配器先抽取**：行为不变地把现有 Claude 逻辑收进 `CliAdapter` 的 Claude 实现，现有测试全绿。
3. **Codex 适配器**：按首版范围实现，再启用外部行与 Continue in TUI（若 §7 验证通过）。
4. **Gap 后续**：按 issue 逐项处理。

测试基线：CI 不依赖真实 `codex` 二进制；适配器单测覆盖 `startCommand`、hooks 配置、能力表，rollout reader 用录制的 rollout 文件做回放 fixture；一组 `CliAdapter` 契约测试让两个实现跑同一组不变量。真实二进制端到端验证只在本地做。测试文件按仓库规则打 `// @module-tag` 标签，PR 描述写明新测试覆盖的风险。

## 修订（2026-12-22，spec GH-70 follow-ups）

- 首版 §6「gap」与后续里程碑已按 issue 逐步补齐：Codex 账号切换/Test/登录终端、MCP/plugin/skills/prompts 配置对话框、Codex commit message、交互命令、图片粘贴与 Transcript 图片回放、context meter、压缩 `.jsonl.zst` rollout 只读、`/new` 线程身份、`--no-daemon` 启动基线与 hook-trust 提示均已落地；能力表通过通用能力标记下发，UI 不按 CLI 名分支。
- **C5 例外扩展**：除 §8 的 `hooks.json` 环境变量守卫合并外，允许适配器在**用户主动通过配置对话框**切换 Codex MCP server 或 plugin 启用状态时，改写 `$CODEX_HOME/config.toml` 中对应 `[mcp_servers.<name>]` / `[plugins."<id>"]` 表的 `enabled`（已安装但表中无该表时插入 `[plugins."<id>"]`），并保留注释、其它表与整体格式；不得据此创建未安装插件或未配置的 MCP server。Transcript、rollout、`thread-writer-locks` 与 `hooks.state` 始终严格只读，不迁移、不压缩写回、不预置/绕过 hook trust。
- 该修订与 [CONSTRAINTS.md](../CONSTRAINTS.md) C5 和 [DESIGN.md](../DESIGN.md) §10.2b/配置对话框说明保持一致；任何更广的 `$CODEX_HOME` 写入仍需新的 ADR。

## 为什么

- 用户需要真实交互式 Codex TUI（与其自带的命令、审批、MCP 行为一致）；非 TUI 驱动会重蹈 ADR-0011 删除 SDK 引擎的覆辙。
- 现有 fork 没有抽象层，语义层全是 Claude 专用；不抽窄适配器的话，`manager`/hooks/transcript 到处出现 `if (cli === 'codex')`。TUI-only 之后需要适配的面比上游 Engine 接口小得多（没有 SDK 事件流、Part 映射、permission 应答），此时加窄接缝成本低。
- 字段与术语用 `cli` / `cliSessionId` 才诚实；继续叫 `claude*` 会误导每个读代码的人。
- gap 列表正好是 Claude 配置读写那一圈外围功能；首版不碰它们，Codex 配置一律在它自己的 TUI / `config.toml` 里改。

## 后果

- `CONTEXT.md`、`docs/terminal-first/GLOSSARY.md` 的 Session / TUI Session / External terminal conversation / CLI Session ID 定义更新，新增 **CLI** 与 **Codex CLI** 术语；`CONSTRAINTS.md` 明确禁止的是非 TUI 的 SDK/OpenCode Engine，TUI CLI 适配器按本 ADR 走。
- 协议与记录字段变更（`cli`、`cliSessionId`）需要加载迁移；状态文件兼容旧记录。
- daemon 新增 `packages/daemon/src/cli/`；`tui-session/manager.ts`、`tui-hooks/*`、`transcript-*` 改为经适配器取实现；前端按能力表隐藏控件。
- 新增 Codex rollout transcript reader 与 fixture 回放测试；真实 Codex 只在本地验证。
- Claude 专属设置/对话框/账号/commit message/交互命令对 Codex 会话隐藏并说明理由。
- 若 spike 无法找到零侵入的 hooks 注入，需要用户 `hooks.json` 合并一条环境变量守卫的命令（可卸载）。

## 备选

- **恢复上游 Engine 接口/支持表/conformance suite**：为已删除的 SDK/OpenCode 形态设计，过重；本 fork 只需要窄适配器。
- **用 `codex exec --json` / app-server 驱动**：非 TUI，违反 ADR-0011 与 C1/C13。
- **全局单 CLI 切换，不按 Session 记录**：同一机器可同时装两个 CLI，切换会破坏已有会话归属；按 Session 持久化更符合"一个 Session 一个驱动"。
- **不做抽象，在 manager/hooks 里按 CLI 名分支**：短期快，长期每个功能都要分支，UI 也会按引擎名裂开。
- **首版就做 Codex 配置对话框/账号/commit message**：Codex 上没有一一对应物，会把改动量放大两倍并拖慢验证。
- **先写 Codex 再抽 Claude**：接口会按 Codex 的形状长歪，无法证明边界对 Claude 也成立。

## 证据

- 2026-12-18 盘问多轮确认全部决策：形态（TUI-in-tmux）、首版范围、共存模型、领域术语与 ADR、适配器形态、字段命名、选择与默认值、外部 Codex 对话、能力缺口、二进制来源与 hooks 注入底线、UI 标识、实施顺序、测试基线。
- 本机探测（Codex CLI 0.176.0-alpha.10，位于 VS Code 扩展目录，不在 PATH）：
  - `hooks` 为 stable feature flag；hook 事件名包含 SessionStart、SessionEnd、PreToolUse、PostToolUse、PermissionRequest、UserPromptSubmit、Stop、SubagentStart、SubagentStop、Notification、PreCompact、PostCompact、Interrupt；`~/.codex/hooks.json` 使用同构的 `hooks.<Event>[].hooks[]` command hook 配置。
  - 新会话无 `--session-id` 参数（需从 `SessionStart` hook payload 或 rollout 的 `session_meta` 发现）；resume 为 `codex resume <uuid>`；`~/.codex/session_index.jsonl` 含 `{id, thread_name, updated_at}`。
  - rollout 位于 `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`，事件类型为 `session_meta` / `event_msg`（`task_started`、`task_complete`、`turn_aborted`、`token_count`、`item_completed` 等）/ `response_item`（`message` 等）/ `turn_context` / `world_state` / `token_usage_record`；与 Claude transcript schema 完全不同。
  - `~/.codex/thread-writer-locks` 目录存在，可能用于活跃持有者探测（待 spike 验证）。
- 代码耦合点见 `packages/daemon/src/tui-session/tmux.ts:239`（`startCommand`）、`packages/daemon/src/claude-bin.ts`、`packages/daemon/src/claude-env.ts`、`packages/daemon/src/tui-hooks/settings.ts`、`packages/daemon/src/transcript-reader.ts`；`claudeSessionId` 在 protocol/daemon/web-svelte 共 87 处引用。