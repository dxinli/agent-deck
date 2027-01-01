# ADR-0043：外部 provider 让位

- 状态：accepted（2026-12-30）；已实现
- 关联：[CONTEXT.md](../../CONTEXT.md)、`docs/reference/settings.md`、`docs/architecture/sessions.md`、`docs/architecture/protocol.md`
- 修订：[ADR-0049](0049-provider-apply.md) 新增用户显式触发的 **Provider apply** 写入层（把浏览器选中的外部 Provider profile 合并写入 Hub 的 CLI user 级配置）；本 ADR 第 1 条“不写 CLI 的 provider 字段”按此限定为不管理/编辑 provider，provider 编辑/存储仍归外部工具，检测与让位规则不变。

## 背景

用户用外部工具（AI Toolbox、CC Switch 一类）把 provider（base URL、凭据、模型）写进 CLI 自己的配置文件：Claude 的 `~/.claude/settings.json`（`env` 里的 `ANTHROPIC_BASE_URL`）、Codex 的 `~/.codex/config.toml`（`model_provider` 与 `[model_providers.<id>]`）。这些文件由 CLI 自己读取；工具可以装在另一台机器上经 SSH 推过来，agent-deck 不参与。

agent-deck 的 **Claude account** / **Codex account** 也在同一批会话里经进程环境注入凭据（`CLAUDE_CODE_OAUTH_TOKEN` / `CODEX_API_KEY`）。两套并存时会打架：设置页显示「用 account A」而实际走了外部 provider，难排查；`CODEX_API_KEY` 还会与 Codex provider 的 `env_key` 撞名。

## 决定

1. **provider 归外部工具，agent-deck 不管理 provider。** 不新增 Provider 概念、不写 CLI 的 provider 字段、不做 provider 的增删改。
2. **检测**：只看 user 级 CLI 配置文件，每次现读磁盘（创建 / 重启 Session、`settings.get`）：
   - Claude：`<claudeDir>/settings.json` 的 `env.ANTHROPIC_BASE_URL` 非空（`CLAUDE_CONFIG_DIR` 覆盖 claudeDir）。
   - Codex：`<codexHome>/config.toml` 顶层 `model_provider = "<id>"` 指向的 `[model_providers.<id>]` 有非空 `base_url`（`CODEX_HOME` 覆盖 codexHome）。
   - Pi 不判定：agent-deck 没有 Pi 的账号设置可让位，Pi 的 provider 由它自己的 `models.json` 决定。
   - 不看 project 级 `.claude/settings.local.json`（那不是 provider 工具写的）。
3. **让位**：检测到外部 provider 时该 CLI 的账号设置整体失效——不注入账号 token（Claude 按 Default，Codex 不导出 `CODEX_API_KEY`），project 级 `account` 覆盖同样被忽略。
4. **可见**：`settings.get` 的 `daemon.externalProvider` 回报 `{ claude, codex }`（absent 于 Side 与旧 Daemon，缺省即 false）。设置页的账号选择器禁用并显示原因；Project settings 的账号行换成同一说明。
5. **不动旧不变量**：`withoutApiKeys` 继续剥掉进程环境里的 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`；provider 凭据只认 CLI 配置文件（`settings.json` 的 `env` 覆盖进程环境，外部工具那条路不受影响）。
6. **不自动重启 Session**：外部工具改完文件，新开 / Restart 的 Session 生效，运行中的 Session 不动（沿用既有规则）。

## 被拒绝的方案

- **agent-deck 自己实现 provider 管理**：重复造配置 UI，也接管不了用户机器上已有的外部工具。
- **staging 目录隔离（仅 Daemon 自己启动的进程生效）**：那要把外部工具写文件的目标目录也一起挪走（`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `PI_CODING_AGENT_DIR`），成本高；用户选择共享真实配置目录。
- **agent-deck 与外部工具互相同步 provider**：两边同时写一份文件，谁赢不确定。
- **放开进程环境里的 API key**：让「CLI 配置文件是 provider 的 SSOT」这条边界变糊。

## 后果

- 文档：`CONTEXT.md` 新增 **External provider**；`docs/reference/settings.md`、`docs/architecture/sessions.md`、`docs/architecture/protocol.md` 各加一段。
- 代码：`packages/daemon/src/external-provider.ts`（检测）、`server.ts`（`claudeEnvFor` / `codexEnvFor` 让位、`daemonInfo.externalProvider`）、`packages/protocol/src/wire.ts`（`SettingsResult.daemon.externalProvider`）、`claude-account-settings.svelte` / `codex-account-settings.svelte`（禁用 + 说明）、`project-settings-dialog.svelte`（账号行换成说明）。
- 测试：检测的单元测试；`settings.get` 现读磁盘的契约测试；两个账号区与 Project settings 的禁用/说明。
