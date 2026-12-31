# Addons

**Addon** 是跑在浏览器里的 agent-deck 定制：主题、面板、band、slash command、消息/代码块的渲染器、效果。由 Hub 的拥有者从 git 仓库或本地目录安装并**批准能力**；装一次，所有连上来的浏览器都生效。addon 只能通过它声明并被批准的能力做事，**不能自己提交 prompt**。

> 别和 **Plugin**（Claude Code 的插件）混：Plugin 是 CLI 的事（`claude plugin …`），Addon 是浏览器 UI 的事。

## 安装与状态

- 来源：git 仓库（含可选的子目录与 ref/sha）或本地目录。装在 `<configDir>/addons/<name>`，登记在 `<configDir>/addons.json`（`source`、`sha`、`approved`、`enabled`、`dev`、`picks`）。
- 状态（`AddonState`）：`enabled`、`disabled`、`needs_approval`（声明的能力没批准完）、`error`（manifest 载入失败）。
- 流程：`addons.install` → `addons.approve`（批准的能力必须**等于**声明的集合）→ 启用。更新会显示新增/移除的能力，重新批准。
- `agent-deck addon dev <path>`：本地开发模式（监听文件夹、热重载、保留上一次好 manifest）；预览页 `#/addon-preview`。
- Lint（只警告，不阻止安装/启用）：`addons.lint` 的发现项（未知 part、未加前缀的名字、CSS 过大、对比度过低、缺资产等）。

## Manifest（`addon.json`）

| 字段 | 说明 |
|---|---|
| `name`、`version`、`description` | 必填；`name` 必须和目录名一致 |
| `agentDeck` | 兼容的 agent-deck 版本范围（`*`、`x.y.z`、`>=x.y`、`^x.y`、`~x.y`）；不匹配时状态是 `error` |
| `capabilities` | 声明需要的所有能力（见下） |
| `themes[]` | 主题（`dark`/`light` 的 CSS 变量；`options` 是用户可调项：boolean/select/range/color） |
| `views[]` | `pane` 或 `band` 的 HTML 视图 |
| `commands[]`、`commandsEntry` | slash command |
| `renderers[]` | 对 `fence:<lang>` 或 `tool:<toolName>` 的渲染器 |
| `effects[]` | 覆盖在 part 或窗口上的 canvas 效果（`ui.effect`） |
| `assets`、`css` | 资产与样式 |

## Pane 视图

`views[].kind === "pane"`（需要 `ui.pane`）固定作为 **Side panel** 的 pane 标签出现，不提供布局位置声明。只有启用的 addon 才显示，未启用时不占入口或空位；宽屏以下进入 **Pane sheet**（遵守视图的 `phone` 规则）；pane 多了走标签行的溢出菜单。ADR-0046 起 addon pane 的桥接 `init` 事件带当前会话的 `side` 与 `cwd`（band / render 帧为空字符串；`Events.init` 类型已包含两者）；v1 桥的请求面只有 `session.read`、`prompt.insert`、`ui.*`、`log`、`net:`，没有 daemon 文件 / git / 会话请求类型；addon 仍只安装在 Hub，不在 Side 上单独安装或列出。

## 能力（capabilities）

固定集合（`packages/daemon/src/addons.ts` 的 `FIXED`）：`session.read`、`prompt.insert`、`ui.status`、`ui.toast`、`ui.pane`、`ui.band`、`ui.command`、`ui.effect`、`log`；其后缀形式：`render.fence:<lang>`、`render.tool:<toolName>`、`net:<origin>`（只允许列出的 origin 联网）。

能力是绑定关系：`views[].kind === "pane"` 需要 `ui.pane`，`band` 需要 `ui.band`，`commands[]` 需要 `ui.command`，`effects[]` 需要 `ui.effect`，`net:` 的 origin 写进 CSP 的 `connect-src`。

## 隔离

- addon 的 HTML 在 sandbox iframe 里跑，CSP 收得很紧（`addonCsp`：`connect-src` 只有批准的 origin）；页面不能直接碰应用 DOM。
- 桥：`agent-deck-addon.js`（`packages/addon-sdk/`，无构建，直接拷进 addon 文件夹；配套 `agent-deck-addon.d.ts` 类型）。它用 postMessage 桥（v1）跟宿主说话。
- 宿主侧按能力闸门（`packages/web/src/addons.ts`）；`prompt.insert` 只是把文字插进输入框，从不自动提交。
- addon 的文件服务带 `no-store`、`nosniff`、`referrer-policy: no-referrer`；路径经过校验（无点段、无符号链接、不出根）。

## SDK 与示例

- `packages/addon-sdk/`：`agent-deck-addon.js` + `agent-deck-addon.d.ts`，导出桥的 API 与类型（`AddonPart`、themes、views、`Events.init` 的 `side` / `cwd` 等）。
- `examples/addons/example/`：一个完整示例（主题、面板、band、command、渲染器、effect、net 能力）。
- 写 addon 的 skill：`plugins/addons/skills/write-addon/SKILL.md`（脚手架、manifest、SDK、lint）。
