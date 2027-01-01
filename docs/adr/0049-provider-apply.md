# ADR-0049：Provider apply（浏览器选文件写入 Hub 的 CLI provider 配置）

- 状态：accepted（2027-01-01）；已实现
- 关联：修订 [ADR-0043](0043-external-provider.md) 第 1 条（“不写 CLI 的 provider 字段”限定为不管理/编辑 provider，新增用户显式触发的 Provider apply 写入层；检测与让位规则不变）与 [ADR-0014](0014-pi-cli-tui-sessions.md) C5（Pi `models.json` 在 Provider apply 下可写，其它情况仍严格只读）；沿用 [ADR-0015](0015-whole-machine-filesystem-trust.md)、[ADR-0023](0023-hub-attach-and-sides.md)、[ADR-0048](0048-side-full-support-and-discovery.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

用户用外部工具（CC Switch 等）在浏览器所在的机器上编辑 CLI provider，并在该机器的浏览器里经 Tailscale 连接另一台机器上的 Hub；Hub 上运行 Claude、Codex、Pi 的会话。用户希望把浏览器侧 CC Switch 已写出的 provider 配置应用到 Hub 的 CLI user 级配置，三个 CLI 都要覆盖。

外部工具没有可用的 SSH 远程写入：浏览器侧主机没有开放 SSH，Hub 也不能直接读浏览器侧主机的磁盘；浏览器不能静默读取本地文件。直接读取 CC Switch 的 SQLite 数据库会绑定其私有 schema，且数据库为 WAL 模式、包含所有 provider 与多个 CLI 的 token，只选主文件可能读到旧值。既有 ADR-0043 决定 provider 归外部工具、agent-deck 不写 provider 字段；现在要在不接管 provider 编辑与存储的前提下，增加一层用户显式触发的窄写入。

## 决定

1. **Provider apply 是用户显式触发的窄写入层**：provider 的编辑与存储仍归外部工具（CC Switch 等），agent-deck 不新增 Provider 实体、不做 provider 的增删改 UI，也不读取外部工具的私有数据库。Provider apply 只把用户从浏览器本地选中的 Provider profile 文件内容合并写入目标 Daemon 主机（第一版仅 Hub 主机）的 CLI user 级配置。
2. **数据流（不走 SSH）**：浏览器用文件选择器读取浏览器所在机器上的文件，把文件内容经现有已认证的浏览器↔Hub WebSocket（Tailscale HTTPS）上传；Hub 解析、校验并生成字段级 diff 预览，用户确认后 Hub 才写入。文件内容不进入 agent-deck settings/DB/日志；除目标文件外不落盘。
3. **三种 CLI 与文件**：
   - Claude：浏览器选 `<claudeDir>/settings.json`；只取 `env` 对象作为 Provider profile。写入 Hub 的 `<claudeDir>/settings.json`：整块替换 `env`，保留其它顶层字段（权限、插件、主题等）。
   - Codex：浏览器选 `<codexHome>/config.toml`（可再选 `<codexHome>/cc-switch-model-catalog.json`）。只取 provider 相关顶层键（`model_provider`、`model`、`model_reasoning_effort`、`model_context_window`、`model_auto_compact_token_limit`、`default_subagent_model`、`model_catalog_json`）、`model_provider` 指向的 `[model_providers.<id>]` 段和 `[agents]` 段。写入 Hub 的 `<codexHome>/config.toml` 时只改确实变化的键/子表，保留 `profiles`、`projects`、`hooks.state`、`mcp_servers` 等表及注释（含被更新段内的注释行与行尾注释）；同时把上传的 model catalog 写到 Hub 的 `<codexHome>/<model_catalog_json 的文件名>`（只接受文件名，拒绝路径分隔符与 `..`）。
   - Pi：浏览器选 `<agentDir>/models.json`（可再选 `<agentDir>/settings.json`）。Provider profile 是 `models.json` 的 `providers` 条目和 `settings.json` 的 `defaultProvider`、`defaultModel`、`enabledModels`（仅在存在时取）。写入 Hub 的 `<agentDir>/models.json` 时合并 `providers`：同名 key 用上传值覆盖、Hub 独有的 provider 保留；写入 `<agentDir>/settings.json` 时只合并上述三个字段，保留 Hub 的其它字段（`packages`、`sessionDir` 等）。
   - 路径以目标 Daemon 自己的 user 级配置目录为准（`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `PI_CODING_AGENT_DIR` 及默认值）。
4. **安全与写入规则**：
   - 只接受上述格式的完整可解析文件；解析失败、缺关键字段、未知结构一律拒绝，不做猜测式补齐；写入前展示字段级 diff 并需用户确认。
   - 写前备份目标文件，写同目录临时文件后原子 `rename`，新文件权限 `0600`；保留无关字段、表与注释。
   - Provider token 等凭据不写入 agent-deck settings/DB/日志，不进入命令行参数或 shell history，不出现在协议日志中。
   - **Remote browser 允许触发**这个专属动作（与现有 `settings.set` 的认证边界一致），但不开放任意 home 文件读写；它只能提交受支持文件的内容并在预览后应用到上述 user 级配置路径。
   - 不自动重启正在跑的 Session；新开或 Restart 的 Session 才生效。Claude/Codex 的 **External provider** 检测与账号让位规则（ADR-0043）不变；Pi 仍不参与外部 provider 判定。
5. **触发与入口**：只在 Settings › Provider 独立分组手动触发（最初放在 Files & Git，后独立为配置项）：每个 CLI 一个卡片，浏览器选文件（支持选择、拖放与移除）→ Hub 返回解析结果与 diff → 用户点 Apply to Hub。不做常驻监听、自动轮询或切换即写；第一版不写 Side（只写 Hub 主机），后续需要再单独扩展。
6. **修订既有 ADR**：ADR-0043 第 1 条中“不写 CLI 的 provider 字段”由本 ADR 限定为“不主动管理/编辑 provider；仅新增用户显式触发的 Provider apply 写入层”；ADR-0014 C5 的 Pi 只读例外增加“用户显式 Provider apply 可写 `models.json` 的 `providers` 与 `settings.json` 的 `defaultProvider`/`defaultModel`/`enabledModels`”，其它情况仍严格只读。

## 被拒绝的方案

- **直接读取 CC Switch 的 SQLite DB**：绑定私有 schema，WAL 未 checkpoint 时只读主文件会读到旧值，且整库包含所有 provider/token；改为由浏览器选 live 配置文件。
- **Hub 经 SSH 读浏览器侧主机**：浏览器侧主机未开 SSH，且需要跨机 SSH 凭据与远程命令通道；浏览器到 Hub 已有 Tailscale 认证 WebSocket，直接用现有通道。
- **让 agent-deck 自己存储/编辑 provider**：重复外部工具，且推翻 ADR-0043 的边界；用户要继续用 CC Switch。
- **整文件覆盖**：会丢失 Hub 上无关配置（Claude 顶层设置、Codex `profiles`/`projects`/`hooks.state`/`mcp_servers`、Pi 其它 providers 与 settings），且无法预览；改为字段/段合并 + diff。
- **自动监听外部工具切换并写入**：隐式写敏感配置、不能确认差异；第一版手动触发。
- **第一版同时写 Side**：增加 Side 路由、远端确认与权限问题；先只写 Hub 主机。

## 后果

- 文档：`CONTEXT.md` 新增 **Provider profile** 与 **Provider apply** 并更新 **External provider** 的关联；修订 ADR-0043、ADR-0014；同步更新 `docs/reference/settings.md`、`docs/architecture/sessions.md`、`docs/architecture/protocol.md`。
- 代码（已实现）：协议新增窄的 Provider apply 消息族（预览/应用；`hub` 路由，Remote browser 可发）；daemon 的 Provider apply 分为共享核心（输入校验与大小上限、脱敏、嵌套 diff、安全写入）与按 CLI 的配置格式模块（Claude JSON、Codex TOML、Pi JSON），三者共享数据结构与 helper；`CliAdapter` 是进程适配器，不适用于各 CLI 配置文件的格式差异，因此没有把配置解析/合并塞进 `CliAdapter`。web 在 Settings › Provider 独立分组新增按 CLI 分卡片的文件选择/预览/应用 UI（按角色命名的文件字段、选择/替换/移除与拖放，不把具体文件名当字段标签）；已补 Claude/Codex/Pi 提取、拒绝非法输入、保留无关字段、原子写与备份、协议/信任边界测试。
- 不改变：外部工具仍是 provider 的编辑/存储方；运行中的 Session 不自动重启；ADR-0043 检测与让位、ADR-0014 其它 Pi 只读约束不变；Pi 不参与 external provider 判定。
