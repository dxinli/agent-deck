# Changelog

## 7.1.4

### Spec / Tickets

- GitHub tracker 下，`/to-spec` 发布的 Spec issue 现在会出现在 Spec 面板，与本地 `.scratch` Specs 一起展示并可只读阅读：显示 issue 编号与 open/closed 状态，支持按 issue 编号查看正文；GitHub 不可用时仍列出本地 Specs 并提示降级原因。
- Tickets 列表与 claim / close / status 操作排除 Spec issue，不再把规格文档当作 Ticket；新增 ADR-0035 记录按正文模板识别 Spec issue 的取舍，并修订 ADR-0016。

## 7.1.3

### 修复

- Claude 会话粘贴/拖放图片改为以 bracketed paste 写入上传路径，由 Claude Code 转成 `[Image #N]` 并复制到自己的粘贴目录；不再显示长绝对路径，悬停缩略图与点击灯箱与其他 CLI 一致。

## 7.1.2

### 清理与性能

- 删除 SDK 时代无调用的残留模块与协议类型（PartIndex、partHash、Event/Snapshot 分页类型、store 分页/快照函数、推送通知器、只读视图缓存序列化等）；三个 CLI hook reducer 共用 hook-core。
- 简化状态机：hook effect 去掉重复的 state/activity 与可推导的 changed；manager 记录去掉冗余 exited 布尔；Replace / Home Terminal / swipe 状态去掉重复字段。
- 优化热路径：预分配环形输出缓冲、按字节解析 DEC 模式、延迟 base64 编码、减少 JSONL/内容搜索/列表版本的逐行拷贝与序列化、缓存 PluralRules 与提示词正则、Transcript 视图记忆化、git graph 哈希索引与长行分片拼接。

## 7.1.1

### 新建会话

- 统一 worktree 入口：移除 Create worktree 菜单项；点击 worktree chip 旁的分支加号即可内联输入分支名，留空使用默认随机名；worktree 在点击 Start 时隐式创建并直接进入新会话。

### 会话与删除

- 统一 Delete 行为：TUI Session 与 exited 外部会话都从列表永久隐藏且不能恢复；transcript 保持只读，后台定时对齐各 CLI 自身 transcript 清理并清理隐藏记录与空 exited 记录。
- 外部终端会话菜单统一为 Resume / Delete，移除 Continue in TUI；被外部终端持有期间保持只读。

### 修复

- `agent-deck update` 失败时保留 npm 退出码与更完整的错误输出。

## 7.1.0

### Transcript 与导航

- 新增 Transcript 模式与 Turn navigator：Session 内按提问导航，支持锚点分页、全量提问索引与键盘操作；手机端 Turn navigator 改为底部抽屉列表。
- Session 内 `/clear`、`/new`、`/fork`、`/resume` 切换后的旧对话不再作为 External 行重复列出。
- 修复关闭 TUI Session 时自身进程被误判为外部占用；启动时按既有 7 天规则清理过期的 exited TUI 行。
- 优化 Transcript 气泡、Turn navigator 滚动/高亮与用户提示词清理。

### Files / Filesystem

- Filesystem 改为面包屑 + 左右两列（当前目录与父级目录），手机端只显示右侧文件列表；目录点击导航、左侧筛选与独立加载/报错。
- 修复右键菜单弹层样式；目录树自动跟随当前目录展开并高亮；Remote root 边界与完整路径面包屑处理对齐。

### SSH Side 与 Open in app

- Open in app 按浏览器分流：Remote browser 用本机 Remote-SSH，禁止远程触发宿主应用；支持 SSH Side 用本机编辑器经 Remote-SSH 打开。

### Session / Tickets / Daemon

- 新建 worktree 后不再自动启动新 Session。
- 修复 Tickets 详情页渲染重叠与验收清单重复。
- 新增 Daemon `start` / `stop` / `restart` 生命周期命令与 GitHub Releases 自更新；`start` 的二维码直接输出到控制台。
- orchestration 插件改为 Claude Code subagent 流水线；恢复 visualize 页面；清理旧 SDK 残留与 Claude-only 文案。

## 7.0.0

破坏性改名：`claude-code-ui` → `agent-deck`。产品现在同时跑 Claude Code / Codex / Pi 三种 CLI，并能把多台机器挂在同一个 Hub 下，旧名字不再成立。

### 改名

- 包 / 命令：`agent-deck`（旧 `claude-ui`）；workspace scope `@agent-deck/*`
- 配置目录：`~/.config/agent-deck`（旧 `~/.config/claude-ui`）；Windows `%APPDATA%\agent-deck`
- 环境变量：`AGENT_DECK_*`（旧 `CLAUDE_UI_*`）
- tmux 会话前缀：`adeck_<id>`（旧 `ccui_<id>`）
- addon：SDK 文件 `agent-deck-addon.{js,d.ts}`，manifest 字段 `agentDeck`（旧 `claudeUi`）
- git config：`branch.<name>.agentDeckCreated`（旧 `claudeUiCreated`）
- 桌面/快捷方式/应用名：`Agent Deck`；WebSocket subprotocol `agent-deck`
- 自更新的包名改为 `agent-deck`（本项目不发布 npm 包，查不到即不提示更新）

### 迁移（一次性）

- 7.0.0 发布时带一个一次性迁移脚本 `scripts/migrate-from-claude-ui.mjs`（`--dry-run` 预览）：停旧 daemon 后运行。搬 config 目录、把在跑的 tmux 会话 `ccui_<id>` 改名 `adeck_<id>`、改写已装 addon 的 `addon.json`、改写 `projects.json` 里各仓库的 git config 标记。每台 Side 各跑一次。**迁移完成后，脚本与网页端的一次性片段已从代码库删除（见 7.0.0 的提交）。**
- 网页端曾在加载时一次性把 `claude-ui.*` 的 localStorage key 拷到 `agent-deck.*`（token、标签页、草稿、主题不丢）；迁移完成后这段代码也已删除。
- 旧会话不丢：CLI 进程在 tmux 里，停止 daemon 不会杀它们；transcript 仍在 CLI 自己的目录里。daemon 起来后会认领改名后的会话。
- 手动一步：shell / systemd 里的 `CLAUDE_UI_*` 改成 `AGENT_DECK_*`。

### 文档

- 文档全部按当前代码重写为中文：`AGENTS.md`（由 `CLAUDE.md` 导入）、`README.md`、`CONTRIBUTING.md`、`CONTEXT.md`（术语表，清掉实现细节）、`docs/architecture/`、`docs/reference/`、`docs/testing.md`、`docs/agents/`。
- 删除上游遗留文档：`docs/spec.md`、`docs/site/`（VitePress 站点与 `docs` CI workflow 一并移除）、上游 ADR。
- fork 的 ADR 原号搬到 `docs/adr/`（0001–0016）；仍有效力的上游决策重新记录为 ADR 0018–0028（中文）；新增 `ADR-0017`（本次改名）。
- 删除已过时的外围文档：`packages/daemon/scripts/README.md`、`packages/web-svelte/{PORTING,MARKDOWN-SPIKE}.md`、`src/stubs.md`、`.claude/skills/implement-issue/`。

### 其它

- 移除未使用的 `jsonc-parser` 依赖；移除 `vitepress` / `vitepress-plugin-llms` 与 `docs:*` 脚本。
- 补上测试环境缺的 devDependency `jsdom`（`npm ci` 后 web 测试可跑）。
- 修复：git.ts 读 Created branch 标记时用了小写键名，与写入的 `agentDeckCreated` 大小写不一致。
