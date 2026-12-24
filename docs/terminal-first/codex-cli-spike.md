# Codex CLI 接入事实调查（Spike）

> 状态：完成 · 2026-12-18（§5 `/new`、§7 图片粘贴/预览与 §8 手工验证状态 2026-12-22，spec GH-70）· 真实 `codex-cli 0.179.0`（Linux/WSL）· 调查阶段未改生产代码
> 方法：每次探测都设置隔离 `CODEX_HOME=/tmp/ccspike/codex-home` 与独立 tmux socket；用本地 mock Responses API 驱动真实 `codex` TUI 的 turn、工具调用、审批、中断、压缩和子代理。用户 `~/.codex` 只读，未改动；下文路径、UUID 已脱敏。  
> 术语按 ADR-0012：CLI / CLI Session ID / Hook Event / Session State / Needs input / Permission Card / Continue in TUI。

## 结论速览

| 主题 | 结论 | 对后续范围的影响 |
|---|---|---|
| 每会话 hooks 注入 | `-c hooks.<Event>=[...]` 可用且与 `hooks.json` 叠加；但首次/变更后 TUI 弹阻塞式 **Hooks need review**，选择信任会把 `[hooks.state]` 写进 `CODEX_HOME/config.toml`。对真实 `~/.codex` **没有原生的零侵入每会话注入**（除非使用未验证的 `--dangerously-bypass-hook-trust` 或预置信任状态的受管 home）。`CODEX_HOME` 隔离可把写入关进受管目录，但每个全新 home 会重新弹信任；用户现有 hooks 不会自动加载。 | 后续 Codex 适配器必须先定注入方案：受管/预置 `CODEX_HOME`，或 ADR-0012 的环境变量守卫 user `hooks.json` 兜底；不能假设“加 `-c` 即静默生效”。 |
| Hook 事件/传输 | 仅 14 个事件：`SessionStart`、`SessionEnd`、`PreToolUse`、`PostToolUse`、`PermissionRequest`、`UserPromptSubmit`、`Stop`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`、`Interrupt`、`PreModelRequest`、`PostModelRequest`。**没有 `Notification`、`PostToolUseFailure`**（在 `hooks.json` 中静默忽略）。handler 只有 `command` / `mcp_tool` / `prompt` / `agent`；**没有 HTTP transport**（`type:"http"` 直接解析失败）。 | Loopback hook 端点必须由 `command` handler 调本地桥（如 curl/node）转发；Needs input 不能依赖 Notification，只能来自 `PermissionRequest`（或未验证的提问工具路径）。 |
| Session ID 发现 | 新会话启动时**只**在 `thread-writer-locks/<uuid>.lock` 出现 UUID；首次提交 prompt 时才写 rollout `session_meta` 并触发 `SessionStart`（`source:"startup"`），此时才有 `session_id` + `transcript_path`。resume 也在首次 prompt 触发 `SessionStart`（`source:"resume"`）。`/clear` 会换新 UUID。 | 不能要求启动后立刻有 CLI Session ID；以 `SessionStart`/新 rollout `session_meta` 为主，锁文件名只作启动期提示（多会话并发有歧义）。`/clear` 后必须更新已记录的 CLI Session ID。 |
| Resume | `codex resume <uuid>` 同 cwd 正常；异 cwd 不加 `-C` 会弹阻塞的 “Working directory · resume” 选择；加 `-C <recorded-cwd>` 直接打开。不存在 ID 输出 `ERROR: No saved session found with ID ...` 退出码 1。 | 适配器启动 resume/Continue 必须带记录 cwd（`-C` 或进程 cwd），否则会话卡在对话框。 |
| 活跃持有者 | `thread-writer-locks/<thread-id>.lock` 是零字节文件，活进程持有 **advisory exclusive `flock`**（`flock -n` 返回 BUSY，`/proc/locks` 可见）；正常退出删文件，`kill -9` 留陈旧文件但无锁。Codex 自己的 `resume` 也会识别并显示 “This conversation is open in another app”。 | **Continue in TUI 可以依赖非阻塞 `flock` 探测**（Linux/WSL），不能依赖文件是否存在；探测时不得创建/改写用户 `~/.codex` 下的锁文件。 |
| Rollout / Part 映射 | JSONL 可映射消息、工具调用/结果、错误；权限请求**不**落 rollout（仅实时 Hook）；子代理可表达（父 `CollabAgentToolCall` + 独立 child rollout + `SubagentStart/Stop`）。标题来自 `session_index.jsonl`。 | 子代理 run 卡可做；Permission Card 只能由 Hook 实时生成，daemon 重启后不可从 rollout 重放。外部列表扫描需过滤 `thread_source:"subagent"` 的 child rollout。 |
| 生命周期 | `UserPromptSubmit` + `task_started` 开始；`Stop` + `task_complete` 结束；中断是 `Interrupt` + `turn_aborted(reason:"interrupted")`（无 `Stop`）。`/compact` 触发 `PreCompact`/`PostCompact`（`trigger:"manual"`）并写 `compacted` 记录；`/clear` 与 `/new` 都开新会话线程（§5 实测）。 | `Needs input` 置位/清除需以 `PermissionRequest` → `PostToolUse`/`Stop`/`Interrupt`/新 `UserPromptSubmit` 推导；`/clear`/`/new` 的线程切换要纳入 Session State 与 ID 更新。 |
| 版本基线 | 验证基线 `codex-cli 0.179.0`；`codex features list` 显示 `hooks stable true`，无需 `--enable`，隔离 home 不写 `[features] hooks=true` 也能用。更老版本下限未知。 | 版本检查至少要求 `>= 0.179.0`（解析 `codex-cli <semver>`）并确认 `hooks` 为 stable/enabled；0.176.0-alpha.10 的旧探测不应当作稳定基线。 |

## 1. Hooks

### 注入方式与零侵入判定

探测命令（隔离 home 中无 `hooks.json`，用 `-c` 注入）：

```sh
CODEX_HOME=/tmp/ccspike/codex-home codex --no-alt-screen --no-daemon \
  -c 'hooks.SessionStart=[{hooks=[{type="command",command="/tmp/ccspike/hook.sh SessionStart",timeout=10}]}]' \
  -c 'hooks.UserPromptSubmit=[{hooks=[{type="command",command="/tmp/ccspike/hook.sh UserPromptSubmit",timeout=10}]}]'
```

TUI 启动先被阻塞弹窗拦截：

```
  Hooks need review
  2 hooks are new or changed.
  Hooks can run outside the sandbox after you trust them.
› 1. Review hooks   2. Trust all and continue   3. Continue without trusting (hooks won't run)
```

选择 “Trust all and continue” 后，`config.toml` 被 Codex 追加：

```toml
[hooks.state."/<session-flags>/config.toml:session_start:0:0"]
trusted_hash = "sha256:<redacted>"
[hooks.state."/<session-flags>/config.toml:user_prompt_submit:0:0"]
trusted_hash = "sha256:<redacted>"
```

`hooks.json` 的信任键同形：`"<CODEX_HOME>/hooks.json:<event_snake>:<group>:<index>"`。**改命令字符串会改变 hash 并再次弹窗**。同一 home 中 `-c` hooks 与 `hooks.json` **叠加**：同一事件两边都执行（实测日志同时出现 `SessionStartCli` + `SessionStartJson`、`UserPromptSubmitCli` + `UserPromptSubmitJson` 及同组 2 个 handler）。

**显式判定**：

- 对用户真实 `~/.codex`：**没有零侵入每会话注入**。`-c` 注入不落文件，但信任确认会写用户 `config.toml`，且每个新命令 hash 都会再弹阻塞弹窗；不确认信任则 hooks 不运行。
- `CODEX_HOME` 隔离：**状态写入不碰用户目录**，但全新 home 每次都要信任弹窗；且不加载用户 `auth.json`/`config.toml`/`hooks.json`/rollouts。Codex 还会往该 home 写 `config.toml`（含 TUI 偏好、信任状态）、SQLite state 与日志；所以不能把用户真实 `config.toml` 软链进去。`/tmp` 下的 CODEX_HOME 会警告 `Cannot create Codex helper binaries...`（TUI 仍可用）。
- 其他路径：`--help` 列出 `--dangerously-bypass-hook-trust`（“Run enabled hooks without requiring persisted hook trust for this invocation”），本次**未执行验证**（安全限制），是否无配置写入、是否可用于受管启动需单独决定。测试过的 `-c` 单键写法 `-c hooks=[...]` 报 `unknown configuration field hooks.type`，应按事件分别写 `hooks.SessionStart=...`。

### 事件、transport、payload 与 timeout/async

事件/transport 证据：

- `codex features list`：`hooks stable true`（无需 `--enable`）。
- `hooks.json` 放 `Notification`/`PostToolUseFailure` 时 TUI 只识别 1 个新 hook（`SessionStart`），无警告；app-server schema 的 `HookEventName` 枚举也无这两项。
- `type:"http"` 的 `hooks.json` 启动警告：`failed to parse hooks config .../hooks.json: unknown variant 'http', expected one of 'command', 'mcp_tool', 'prompt', 'agent'`。
- 其余 14 个事件均可解析；`PreModelRequest`/`PostModelRequest` 在每次模型调用前后触发。

实测 payload（公共字段省略长路径，均为 sanitized JSON）：

| 事件 | 实测字段 | 触发时机 |
|---|---|---|
| `SessionStart` | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`model`、`permission_mode:"default"`、`source:"startup"\|"resume"` | **首次 prompt/恢复后的首次 prompt**，不是 TUI 启动 |
| `SessionEnd` | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`reason:"other"` | TUI 退出 |
| `UserPromptSubmit` | 公共 + `turn_id`、`prompt` | 提交 prompt |
| `Stop` | 公共 + `turn_id`、`stop_hook_active:false`、`last_assistant_message` | 回合正常结束；中断时不触发 |
| `PreToolUse` | 公共 + `turn_id`、`tool_name:"Bash"`、`tool_input:{"command":"echo ..."}`、`tool_use_id` | 工具执行前 |
| `PostToolUse` | 同 `PreToolUse` + `tool_response:"..."` | 工具结束（含沙盒失败） |
| `PermissionRequest` | 公共 + `turn_id`、`tool_name:"Bash"`、`tool_input:{"command","description","sandbox_permissions":"require_escalated"}`；**无 `tool_use_id`** | 审批弹窗出现时；无批准/拒绝结果事件 |
| `SubagentStart` | `session_id`（父）、`turn_id`、`transcript_path`（**child rollout**）、`agent_id`（child ID）、`agent_type:"default"`、`cwd`、`model` | 子代理启动 |
| `SubagentStop` | `session_id`（父）、`turn_id`、`transcript_path`（父 rollout）、`agent_transcript_path`（child rollout）、`agent_id`、`agent_type`、`last_assistant_message` | 子代理结束 |
| `PreCompact` / `PostCompact` | 公共 + `turn_id`、`trigger:"manual"` | `/compact` 前后 |
| `Interrupt` | 公共 + `turn_id` | Esc 中断回合 |
| `PreModelRequest` / `PostModelRequest` | `kind:"sampling"`、`request_id`、`attempt_number`、`session_id`、`thread_id`、`turn_id`、`cwd`、`transcript_path`、`model`；Post 另有 `status:"completed"\|"failed"`、`error`、`token_usage`、`response_id` | 每次模型请求 |

`hooks.json` 配置支持字段（schema 与实测）：`type:"command"`、`command`、`timeout`（秒）、`async`、`matcher`、`onFailure:"continue"|"block"`、`statusMessage`、`additionalContextLimit`、`commandWindows`。行为实测：

- 同组多个 hook 并发启动；`timeout:1` 的同步 hook `sleep 3` 在约 1s 被杀（无结束标记），turn 在被阻塞约 1s 后继续。
- `async:true` 的 `sleep 3` hook 在 turn 结束（`Stop`）后才结束，不阻塞 turn。
- 默认 timeout 数值、超时上限、`onFailure`/PermissionRequest 决定字段语义未测（unknown/risk）；`hooks.json` 的 `prompt`/`agent` handler 在二进制中标为暂不支持。

### GH-52 注入方案决定（实现事实）

Spike 的“没有原生零侵入每会话注入”结论按 **ADR-0012 最后手段** 落地，不采用受管 `CODEX_HOME`（会丢失用户 `auth.json`/配置/rollout，且每个新 home 仍重新弹信任）：

- 适配器在 `$CODEX_HOME/hooks.json` 中合并 **每个事件一条静态 command**（12 个事件：`SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PermissionRequest`、`Stop`、`Interrupt`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`）。Codex 0.179.0 对 `SessionEnd`/`Interrupt` 的 timeout 上限为 3 s（超出会 clamp 并告警），且 `SessionEnd` 总是同步执行（`async: true` 会告警）；因此 `SessionEnd` 用 `async: false, timeout: 3`，`Interrupt` 用 `async: true, timeout: 3`，其余事件用 `async: true, timeout: 10`。命令是 `'<node>' '<hooksDir>/codex-hook.mjs'`，跨会话/端口不变（信任 hash 稳定）；用户已有的 key/hook 原样保留，合并幂等并会把已有本适配器条目的 timeout/async 刷成上述值，不碰 `config.toml`。`Pre/PostModelRequest` 不注册（每次模型调用都会起进程，且 Session State 不需要）。
- 每次启动（含 restart/reconcile）在 tmux `new-session` 前写 0600 标记 `<hooksDir>/codex-<sessionId>.json`（只含 loopback URL 与 per-session token），并在 tmux 启动命令里 `export CODEX_UI_HOOK_SESSION='<sessionId>'`；token 不进 `hooks.json`、命令行或公开行。
- 共享桥 `codex-hook.mjs`：没有 `CODEX_UI_HOOK_SESSION`（普通终端 `codex`）或 session id 不合法时立即 exit 0，不读文件、不发请求；有该环境变量时读 stdin JSON、4 s fetch / 5 s 硬退出 POST 到标记里的 loopback 端点，吞掉一切错误、永远 exit 0、不写 stdout/stderr（C6/C9）。
- 删除会话/清理孤儿时删标记；没有 Codex 标记后从 `hooks.json` 移除仅属于本适配器的 handler（由脚本路径识别），若文件只含这些 handler 则删除该文件；不碰用户条目，不碰 Claude 的 `<hooksDir>/<uuid>.json`/`hook-post.mjs`。
- **信任弹窗如实保留**：Codex 首次看到/变更 hooks 时会弹阻塞式 “Hooks need review”，选 “Trust all and continue” 后 hooks 才运行（信任 hash 算法未反推，不能预置；`--dangerously-bypass-hook-trust` 未验证且未使用）。未信任/超时/失败只会让侧栏降级（`hooks: "degraded"`），TUI 输入输出不受影响；命令字符串跨会话静态，用户信任一次后不会因新会话或端口变化重复弹窗。

## 2. Session 身份与 resume

- 新交互会话没有 `--session-id`。TUI 启动时仅创建 `$CODEX_HOME/thread-writer-locks/<uuid>.lock`；**rollout 和 `SessionStart` 到首次 prompt 才出现**。首次 prompt 后写入 `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local-ts>-<uuid>.jsonl`，`session_meta` 含 `session_id`/`id`（主会话两者相同）、`cwd`、`originator:"codex-tui"`、`cli_version`、`source:"cli"`、`thread_source:"user"`。
- `SessionStart` 在首次 prompt 触发（`source:"startup"`）；`codex resume` 后同样在首次 prompt 触发（`source:"resume"`）。若会话未发 prompt 就退出，可能只在退出时写一条仅含 `session_meta` 的 rollout。
- Resume 证据：

```text
$ CODEX_HOME=$H codex resume <missing-uuid>
ERROR: No saved session found with ID <missing-uuid>. Run `codex resume` without an ID to choose from existing sessions.
EXIT:1
```

异 cwd 不带 `-C`：TUI 停在 `Working directory · resume`，选项 1/2/3/4（本次/恢复 cwd、记住选择）＋`enter continue · esc use session · ^c quit`；带 `-C <recorded-cwd>` 从其他 cwd 启动则直接打开，无提示。同 cwd 恢复后标题/历史保留，rollout 追加新 turn。

## 3. 持有者探测（Continue in TUI）

```text
$ ls $CODEX_HOME/thread-writer-locks        # 运行中
.coordination.lock  <thread-id>.lock
$ flock -n $CODEX_HOME/thread-writer-locks/<thread-id>.lock -c 'echo FREE' || echo BUSY
BUSY
$ grep <inode> /proc/locks
22: FLOCK  ADVISORY  WRITE <pid> 08:30:<inode> 0 EOF
$ kill -9 <pid>; flock -n .../lock -c 'echo FREE'
FREE   # 陈旧文件仍在，/proc/locks 无该项
```

正常退出会删除 `<thread-id>.lock`；`kill -9` 留下零字节陈旧文件但无锁（真实用户目录也见过陈旧文件）。因此**文件存在 ≠ 被持有**。活进程 `codex resume` 同 ID 会停在 `🔒 This conversation is open in another app`（`r retry · f fork`），自己也不会抢占写锁。**结论：Continue in TUI 可以依赖非阻塞 `flock` 探测（或 Linux `/proc/locks`）**；探测时不要创建锁文件（不存在即无人持有）。

## 4. Rollout 事件与 Part 映射

文件：`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`，每行 `{timestamp, ordinal, type, payload}`；监听新文件或增量读取即可。0.179 的 `session_meta.history_mode` 为 `"paginated"`，仍有普通 JSONL；二进制中另有 rollout 压缩（`.jsonl.zst`）、`migrate-rollouts`、SQLite state DB 等能力（本次未启用，列为 reader 风险）。

| 记录 | 实测形状 | 映射到共享 Part |
|---|---|---|
| `session_meta` | `session_id`、`id`、`cwd`、`originator`、`cli_version`、`source`（主为 `"cli"`，子代理为 `{"subagent":{"thread_spawn":{...}}}`）、`thread_source`、`model_provider`、`base_instructions`、`history_mode`、`context_window`、`parent_thread_id`/`agent_nickname`（子代理） | Session 身份/cwd；主会话 `id` 即 CLI Session ID；过滤 `thread_source:"subagent"` 不列外部行 |
| `event_msg` `task_started` | `turn_id`、`root_turn_id`、`turn_attribution{turn_trigger,...}`、`started_at`、`model_context_window` | 回合开始（Activity running） |
| `event_msg` `task_complete` | `turn_id`、`last_agent_message?`、`error?{message,codex_error_info}`、`started_at/completed_at/duration_ms` | 回合结束；`error` → Error Part |
| `event_msg` `turn_aborted` | `turn_id`、`reason:"interrupted"`、时间/耗时 | 中断/Error 状态 |
| `event_msg` `item_completed` | `turn_id`、`item`（见下）、`started_at_ms/completed_at_ms` | 干净的用户/助手消息、工具卡、子代理卡 |
| `event_msg` `token_count` / `thread_settings_applied` | 用量/上下文窗口；模型/审批/权限配置快照 | 可选元数据（首版 context/token meter 为 gap，不展示） |
| `response_item` `message` | `id`、`role:"developer"\|"user"\|"assistant"`、`content[{type:"input_text"\|"output_text","text"}]`、`internal_chat_message_metadata_passthrough.turn_id` | 助手消息；user 含 `<environment_context>`/`<skills_instructions>` 等 harness 消息需过滤/去重 |
| `response_item` `function_call` | `name`（如 `exec_command`）、`arguments` JSON、`call_id`；命名空间工具另有 `namespace`（如 `multi_agent_v1`） | Tool call Part（`call_id` 关联结果） |
| `response_item` `function_call_output` | `call_id`、`output`（含 Chunk ID / Wall time / exit code / Output 的字符串） | Tool result（回退来源） |
| `turn_context` | 每回合 `turn_id`、`cwd`、`approval_policy`、`approvals_reviewer`、`permission_profile`、`model`、`sandbox_policy`、`collaboration_mode`、`multi_agent_version:"v1"` | 回合元数据；不产生可见 Part |
| `world_state` | `full`、`state{agents_md, collaboration_mode, environments, host_skills, filesystem...}` | 上下文/技能快照，跳过 |
| `token_usage_record` | `thread_id`、`turn_id`、`response_id`、`usage{input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens,total_tokens}`、turn/thread 汇总 | 用量元数据（首版不展示） |
| `compacted` | `payload.message`（压缩摘要文本） | 压缩标记/摘要（可选 Part 或跳过） |

`item_completed.item` 实测类型：`UserMessage`（`content[{type:"text","text"}]`，干净用户文本）、`AgentMessage`（`content[{type:"Text","text"}]`，与 assistant `response_item.message` 同内容，需按 id 去重）、`CommandExecution`（`id=call_id`、`command:["/bin/bash","-lc","..."]`、`cwd:"file://..."`、`status:"completed"\|"failed"`、`aggregated_output`、`exit_code`、`duration`、`parsed_cmd`）、`ContextCompaction`、`CollabAgentToolCall`。

- 工具卡优先用 `function_call` + `item_completed.CommandExecution`（结构化输出/退出码/失败原因）；`function_call_output` 为回退。`exec_command` 在 Hook 中映射为 `tool_name:"Bash"`，`tool_input{command}`。
- **Permission request**：实测批准/拒绝 turn 的 rollout 中**没有**权限请求记录（没有 Approval/Request 类型）；只有实时 `PermissionRequest` hook 有 `tool_name`/`tool_input`。read-only Permission Card 必须由 Hook 实时生成，且无 `tool_use_id`，只能按 `turn_id + tool_input` 关联；无“已答复”hook，需在 `PostToolUse`/`Stop`/`Interrupt`/新 turn 时清除。daemon 重启后无法从 rollout 重放权限卡（risk）。
- **错误**：`task_complete.error`、`turn_aborted.reason:"interrupted"`、`CommandExecution.status:"failed" + aggregated_output`（如 `Command denied by sandbox`）、`PostModelRequest.status:"failed"`。
- **子代理可表达**：父 rollout `event_msg item_completed` 的 `CollabAgentToolCall`（`tool:"spawn_agent"`、`sender_thread_id`、`receiver_thread_ids`、`receiver_agents[{thread_id,agent_nickname}]`、`prompt`、`model`、`reasoning_effort`、`agents_states`）＋同目录独立 child rollout（`session_meta.session_id`=父 ID，`id`=child ID，`parent_thread_id`，`thread_source:"subagent"`，`source.subagent.thread_spawn{depth,agent_nickname,agent_role}`）＋ `SubagentStart/Stop` hooks（`agent_id`、`agent_transcript_path`）。可据此画 subagent run 卡并读取 child 消息/工具调用；外部列表必须跳过 child rollout。
- **标题**：`$CODEX_HOME/session_index.jsonl`，每行 `{"id","thread_name","updated_at"}`；本机实测新会话首 prompt `"say hi"` → `thread_name:"say hi"`，后续追加 turn 不更新该行；`session_meta` 无标题字段。标题取 `session_index.jsonl`，回退首条用户消息；rename 更新索引（未测 rename 命令细节）。

## 5. 生命周期

- 回合：`UserPromptSubmit` 先于 `SessionStart`（新/恢复的首 prompt 除外），随后 `task_started`；正常完成 `Stop` + `task_complete(last_assistant_message)`；Esc 中断 `Interrupt` + `turn_aborted(reason:"interrupted")`，未观察到 `Stop`。
- `PermissionRequest`：仅在审批弹窗（`exec_command` 带 `sandbox_permissions:"require_escalated"`）时触发，TUI 仍自己弹窗；hook 同步等待决定（模式见 schema；只读 hook 直接 exit 0 不改变弹窗）。Needs input 应以 `PermissionRequest` 置位、以工具结束/回合结束/中断/新 prompt 清除。`Notification` 不存在；Plan 模式 `request_user_input` 工具是否触发 hook 未测（risk）。
- `/compact`：存在（TUI 描述 “summarize conversation to prevent hitting the context limit”）；触发 `PreCompact`/`PostCompact`（`trigger:"manual"`），TUI 显示 `Context compacted`，rollout 追加顶层 `compacted` 与 `item_completed.ContextCompaction`。自动压缩的 `trigger` 值未测。
- `/clear`（“clear the terminal and start a new chat”）：实测在已恢复会话中执行后**换新线程 UUID**：新建 `thread-writer-locks/<new-id>.lock`、新 rollout、新 `session_index` 行，后续 hooks 的 `session_id`/`transcript_path` 变为新 ID；旧 rollout 保留，运行中旧锁文件仍在。适配器必须在 `/clear`/`/new` 后接收新 `SessionStart`/rollout ID 并更新 Session 的 CLI Session ID（risk）。
- `/new`（“start a new chat during a conversation”）：2026-12-22 用隔离 `CODEX_HOME` + 独立 tmux + 本地 mock Responses provider + hooks 日志脚本实测（`codex-cli 0.179.0`，`--no-alt-screen --no-daemon`，未使用真实凭据、未触碰用户 `~/.codex`；hooks 在 TUI 中选 “Trust all and continue”）。结论：
  - 在已有回合（prompt `first`）的线程里执行 `/new` 后，TUI 立即回到全新 composer，立刻创建新锁 `thread-writer-locks/<new-id>.lock`；旧锁文件仍在；**没有 `SessionEnd`**。首个 prompt（`second`）之前没有新 rollout 或 `session_index` 行。
  - 新线程首个 prompt 后写入新 `sessions/YYYY/MM/DD/rollout-<ts>-<new-id>.jsonl`（`session_meta.session_id`/`id` 为新 UUID、`cwd` 相同），并追加 `session_index.jsonl` 行 `{"id":"<new-id>","thread_name":"second"}`；旧 rollout 与旧索引行保留，新 rollout 不含旧线程消息。
  - hooks 继续触发且 `session_id`/`transcript_path` 指向新线程，无需重新信任。该次实测中新线程首个 prompt 的 `UserPromptSubmit`（新 `session_id`、新 `turn_id`）先于 `SessionStart` 到达（两者都是 async command hook）；`SessionStart` payload 的 `session_id`、`transcript_path` 为新线程，**`source` 是 `"startup"`，不是 `"clear"`**。
  - 同一隔离 home 中对比 `/clear`：同样换新锁/rollout/索引并保留旧文件，但 `SessionStart.source` 为 `"clear"`，且该次 `SessionStart` 先于 `UserPromptSubmit`。
  - 对实现的含义：`/new` 不能靠 `SessionStart.source` 识别，必须按记录当前 `cliSessionId` 是否变化处理（切换即重置派生标题、广播 Transcript 变更（`transcript.changed`）、刷新 discovery 快照以免旧 rollout 被再次认领）；`UserPromptSubmit` 可能先到，`SessionStart` 同 ID 到达时也要让新 rollout 触发 Transcript 刷新。
- 退出：`SessionEnd(reason:"other")`；正常退出删除锁文件。

## 6. 版本基线与负向/意外发现

- 基线：`codex --version` → `codex-cli 0.179.0`；`codex features list | grep hooks` → `hooks stable true`。隔离 home 未写 `[features] hooks=true` 也能用；`multi_agent_v2 stable false`（默认关闭），旧 `multi_agent deprecated true` 且 `spawn_agent` 实际可用（child `multi_agent_version:"v1"`）。更低版本的下限未验证（旧事实来自 0.176.0-alpha.10），适配器版本检查建议以 `>= 0.179.0` 为基线并解析 `codex-cli <semver>`，必要时再校验 `hooks` stage。
- 0.179 新增后台 shared daemon、app-server、SQLite state/threads、rollout 压缩/迁移等；本调查全部加 `--no-daemon`。**已核对**（2026-12-22，隔离 `CODEX_HOME`）：`codex --no-daemon --help` 明确列出 `--no-daemon  Run without the shared background server, even if it is already running`，`codex --no-daemon --version` 输出 `codex-cli 0.179.0`；启动参数测试覆盖新建/resume。**仍未验证（owner 手工）**：完整 agent-deck 下并发多个真实 Codex Session（各自创建、重启、resume）时的锁/rollout 无争用行为；共享 daemon 自身的影响未在本机多会话实测，生产启动固定 `--no-daemon` 规避。
- 需要调整后续范围的点：① 零侵入 hooks 注入不成立，先定注入策略；② 无 `Notification`/HTTP hook；③ 新会话 ID 启动期只在锁文件名、`SessionStart` 在首 prompt、`/clear` 换 ID；④ 权限请求无 rollout 持久化/无答复 hook；⑤ 子代理 child rollout 混在 sessions 目录且 `session_meta.session_id` 指向父，扫描/外部列表必须过滤；⑥ rollout 格式/存储正在演进（paginated、压缩、迁移），reader 要按 0.179.0 fixture 容错并用隔离真实会话录制 fixtures。

## 7. 图片粘贴/拖放验证（GH-73）

> 2026-12-22 · 真实 `codex-cli 0.179.0` · 隔离 `CODEX_HOME=/tmp/...`（不读写用户 `~/.codex`）· 假 `OPENAI_API_KEY` + 本地 mock Responses API（返回 500，只记录请求与 rollout）· tmux 运行 `codex --no-daemon --no-alt-screen`。

- **路径输入会附加图片**：在 composer 输入本地图片绝对路径即被 Codex 识别并立即显示 `[Image #1]`（无需回车或尾部空格）。输入 `/tmp/codex-clipboard-*` 之外的绝对路径同样有效：提交后 Codex 把文件复制到自己的 `codex-clipboard-<随机>.png`（0600），rollout 的 `response_item` 记录 `<image name=[Image #1] path="/tmp/codex-clipboard-<随机>.png">` + `input_image` data URL，`item_completed` 记录 `local_image` 同路径；模型请求 `input` 也包含该 `input_image`。因此 **不需要** 实现剪贴板桥（Codex 自己的 `ctrl+alt+v` Paste image 快捷键未使用）。
- **带空格/特殊字符路径**：无引号路径含空格不会被识别（保持普通文本）；shell 风格的引号/转义有效——双引号 `"/tmp/a b/x.png"`、单引号 `'/tmp/a b/x.png'`、反斜杠转义、`file:///...` URL 都转为 `[Image #1]`；带 `'` / `"` 的路径经单引号转义（`'it'\''s.png'`）或双引号转义也可识别。适配器因此总是输出 POSIX 单引号转义的路径 token + 空格。
- **多个图片**：依次输入两个路径（各自带尾随空格）得到 `[Image #1] [Image #2]`。注意 Codex 的 marker 编号按单条 prompt 从 `#1` 开始（两次独立提交的单图 prompt 都记录 `[Image #1]`），rollout 里不同 turn 复用同一编号；`tui.image` 已增加可选 `occurrence`（0-based，按对话回合顺序）并由终端 marker 在缓冲区中的同号出现次序解析，daemon 单测覆盖两回合复用 `#1` 的区分，缺省仍取最新以兼容旧客户端。
- **非图片**：普通文本文件路径及内容是文本的伪装 `.png` 都保持文本输入，不出现 marker；适配器在写入终端前校验扩展名与 PNG/JPEG/GIF/WebP 文件头，失败返回 `image_unsupported` 且不写终端（prompt 文本不变）。
- **预览**：对探测会话的真实 rollout 调用共享 `findCodexPromptImage(file, 1, ["/tmp"])` 返回 `{ path: "/tmp/codex-clipboard-…png", root: "/tmp" }`。rollout 尚未写入（未提交的输入行 marker）时原来无映射；现行实现由 daemon `attachImage` 暂存本次 prompt 的上传图（按 `[Image #N]` 顺序，提交 hook 或 rollout stamp 变化时清空），`tui.image` 在 Session uploads 内校验后返回预览，非法/缺失时仍为 `not_found`，UI 不显示预览也不报错。
- **未验证（owner 手工）**：真实浏览器拖放/粘贴事件到完整 agent-deck daemon（含 `fs.upload` → `tui.imagePaste` 全链路与悬停缩略图）、真实模型回复（mock API 只验证到 rollout/请求 payload）。Web 端 drop 与 paste 共用同一 `fs.upload` + `tui.imagePaste` 路径（且都受 Session 上传目录 allowlist 限制），组件测试覆盖 paste 与 drop 两种事件。
## 8. 手工验证状态（spec GH-70 follow-ups，2026-12-22）

> 环境：`codex-cli 0.179.0`，所有探测使用隔离 `CODEX_HOME=/tmp/...`（不读写 `~/.codex`），无真实凭据；未启动真实 agent-deck 浏览器会话的项明确列在右列。
> 说明：自动化测试一律不启动真实 CLI（C11）；下表左列是本次实际对真实 `codex` 二进制/隔离 home 的核对结果，右列是仍需 owner 用真实账号/浏览器/交互完成的手工验收。

| 项目 | 已核对（真实 0.179.0 / 隔离 CODEX_HOME / mock 或 CLI 帮助） | 仍需 owner 手工 |
|---|---|---|
| Codex 登录终端（GH-78） | 隔离 home 执行 `codex login`：启动本地登录服务器 `http://localhost:1455` 并打印 `auth.openai.com` 授权 URL，进程等待浏览器回调；`codex login --help` 列出 `--device-auth`/`--with-api-key`。本次仅做非交互探测（stdin 关闭，5 s 后结束），未完成真实登录；终端标题/参数/标记由组件与 daemon 测试覆盖。 | 从 Settings 打开 "Codex login" 终端，在真实浏览器/账号完成授权并确认终端焦点、尺寸与退出后设置刷新。 |
| MCP 登录/登出（GH-74） | 用本地 mock OAuth MCP server（隔离 `CODEX_HOME`、单条 HTTP MCP 配置）实测 `codex mcp login --no-browser demo`：完成 protected-resource/authorization-server 发现与动态注册，打印 `Authorize the MCP server...` + 授权 URL，并在 stdin 等待 `Callback URL`；stdin 关闭时以 `No OAuth callback URL received before input closed` 退出。`codex mcp login/logout --help` 与空 home 的 `mcp list --json` 也已核对；held-process 授权 URL/回调粘贴流程由 fake login runner 测试覆盖。 | 在真实 OAuth MCP server 上用真实浏览器完成一次回调粘贴登录与 `mcp logout`，确认 token 缓存写入/清除与列表状态。 |
| API-key 账号 Test / ephemeral exec（GH-77） | 隔离 home 执行 `codex exec --ephemeral --sandbox read-only --color never --skip-git-repo-check --ignore-user-config -`：无 key 时退出码 1 并报 `Not logged in. Run codex login or set CODEX_API_KEY.`；带假 `CODEX_API_KEY` 时启动但本环境访问模型端点超时，未生成 `sessions/` rollout；确认一次性执行不落持久 session/rollout。成功回复路径由 fake one-shot runner 测试覆盖。 | 用真实 Codex API key（或可用 mock provider）在 Settings 点 Test 看到成功回复，以及无效 key 的拒绝反馈。 |
| 插件安装/启停/更新（GH-75） | 隔离 home 建本地 `.claude-plugin/marketplace.json` 后：`codex plugin marketplace add <dir>`、`codex plugin add sample@debug` 成功，`config.toml` 写入 `[plugins."sample@debug"] enabled = true`；`plugin list --json --available` 会反映 `enabled = true/false`；移除该表后插件显示为未安装（说明启停表由 Codex 持久化，缺表时只为已列出的已安装插件插入）。远程 marketplace 升级未联网实测；Update 的升级命令/错误分类由 fake runner 测试覆盖。 | 真实远程 Git marketplace 安装、启用/禁用开关往返、Update 升级与失败反馈；确认对话框在真实 Codex 项目显示用户级说明。 |
| 压缩 `.jsonl.zst` rollout 回放（GH-80） | 自动化测试用真实 zstd 压缩 fixture 覆盖拼接 frame、字节/行上限、截断与损坏降级；真实 Codex 0.179 默认未开启 rollout 压缩，本次未让 Codex 产出 `.zst` 文件。 | 若真实 Codex 启用压缩/迁移，用其实际 `.jsonl.zst` rollout 打开 Transcript 与上下文仪表复核。 |
| Hook trust 提示（GH-83） | spike §1 与 §5 的真实 0.179 会话已观察到首次/变更 hook 的阻塞式 "Hooks need review" 提示和信任后 `hooks.state` 写入；信任状态只读解析、提示出现/清除由单元与组件测试覆盖。 | 在完整 agent-deck 中用真实 Codex Session 看到提示、在 TUI 信任 hooks 后提示自动消失且侧栏恢复。 |
| `--no-daemon` 基线（GH-82） | 见 §6：0.179 帮助与 `--no-daemon --version`、spike 全部探测与 launch-command 测试均已使用该参数。 | 完整 agent-deck 中并发两个真实 Codex Session 的创建/重启/resume，确认无锁/rollout 争用。 |
| 粘贴路径与 `/new`（GH-73/GH-81） | §7 的真实 0.179 + 本地 mock Responses provider 实测确认路径输入附加图片、rollout wrapper/`codex-clipboard-*` 与预览解析；§5 的 mock provider + tmux 实测确认 `/new` 新锁/新 rollout/`SessionStart.source:"startup"`；两回合复用 `#1` 的 occurrence 消歧由 daemon 测试覆盖。 | 真实浏览器拖放/粘贴到完整 daemon（同一上传+attach 路径，组件测试已覆盖事件）、真实账号多回合图片悬停预览、`/new` 后在真实 TUI 中继续对话与刷新。 |
| Claude Sessions 不受影响 | 自动化测试覆盖 Claude 不发 `tui.context`、图片粘贴仍走原有路径输入、登录终端仍发送 legacy `login: true`、配置/技能对话框行为不变。 | 如需，随真实 Claude 会话做一次回归冒烟。 |
