# 测试策略

按风险写测试。测试是为了保护用户依赖的行为，不是为了覆盖率。

## 保留规则（Keep rule）

提交的测试必须属于至少一组：

| 组 | 含义 |
|---|---|
| user-visible | 它坏了，用户会看到错误输出、丢工作，或被卡住。 |
| regression | 复现一个修过的 bug：修复前失败、修复后通过。 |
| contract | 钉住包之间的边界（daemon ↔ protocol ↔ web 的线上类型、对录制 fixture 的 adapter 解析）。 |

开发时探索分支的测试可以写；提交前，删掉所有不属于以上三组的测试。

## 风险

风险 = 用户影响 × 使用频率。技术领域（协议、并发、远程 Side）本身不是风险；只有当它坏掉会造成下表的后果时才测。

| 频率 \ 影响 | 丢数据/安全/卡住 | 错且用户看得见 | 错但用户难察觉 |
|---|---|---|---|
| 常用流程 | 单测 + E2E | 单测 + E2E | 单测 |
| 少用流程 | 单测（必须有） | 单测 | 不测 |

下列因素把影响升一级：

| 因素 | 例子 |
|---|---|
| 不可撤销 | rollback、删 worktree、丢 stash、删文件 |
| 静默失败（结果错、没报错） | Transcript 少一个 part、diff 错、commit 漏文件 |
| 外部依赖的格式会变 | Claude Transcript JSONL、CLI 控制通道、git 输出 → 对录制 fixture 写 contract 测试 |
| 首次运行（安装、登录、设置） | 登录 provider、Side 安装错误、launcher 设置 |
| 平台相关 | Windows/WSL 路径与 shell、390px 布局 |

只在**裁剪顺序**上参考：改动频繁、历史 bug 多、逻辑复杂（状态机、异步）的最后才裁。

## 规则

1. 不为覆盖率写测试。
2. 加测试前先找同一行为的已有测试，扩展它。
3. 测可观察的行为（输出、渲染的 DOM、发出的消息、写到盘上的文件），不测内部实现（私有函数、调用次数、状态形状）。
4. 每个行为只由一层负责：单测负责逻辑与边界，contract 负责线上类型，E2E 只覆盖下面关键旅程的幸福路径。别把边界情况在 E2E 里再测一遍。
5. 不测平凡的 getter/setter、纯类型代码、框架/库自身行为。
6. 修 bug：在能复现它的最低层写恰好一张 regression 测试。
7. 同一行为不同输入用参数化（`it.each`、Scenario Outline）；别把无关行为塞进同一张表。
8. 行为改了：更新已有测试。只有新模块才建新测试文件。
9. E2E 只覆盖下面的关键旅程。
10. PR 描述里对每张新测试写清它覆盖的风险；测试名写行为，不在代码里写 risk 注释。
11. 不稳定的测试修掉或删掉，不用重试掩盖。
12. 旅程或大渲染测试（多个检查共用一个昂贵的 setup，比如一个 daemon 或整页渲染）：一个 setup、一个测试里按序检查，每个检查用 `expect.soft(value, "<step name>")`，失败时能自己报出是哪步、且不掩盖下一步。regression 测试别塞进旅程，它单独一条，失败时能报出 bug。

## Tags

每个测试至少带一个 keep-group tag。`vitest.config.ts` 声明了这些 tag（`vitest.tags.ts`）：未知 tag 会让测试失败；没有 keep-group tag 的测试文件会在测试开始前就中止整次运行（单文件跑和 IDE 跑也一样）。

| Tag | 类型 | 含义 |
|---|---|---|
| `user-visible` | Keep 组 | 见保留规则。 |
| `regression` | Keep 组 | 见保留规则。它修的 issue 带 `bug` 标签，或修它的 commit 新加了这张测试，就记作 regression。 |
| `contract` | Keep 组 | 见保留规则。 |
| `slow` | 速度 | 全量跑里耗时长的文件（按一次 JSON reporter 的实测）。 |
| `smoke` | 速度 | 关键旅程核心的快速检查。 |

- 默认写在文件级：文件顶部 `// @module-tag user-visible`，可以写多个。
- `regression` 加在文件的 `user-visible`/`contract` 旁边，而不是替代它：只有整文件都是回归测试时才写文件级；否则写在测试自己或它的 `describe` 上（`it("…", { tags: ["regression"] }, …)`）。怎么找到它是哪张回归测试：它引用的 issue 带 `bug` 标签，或最后写它调用行的 commit 是 fix（主题 `fix…`，或 `GH-<n>` 带 `bug` 标签）。
- `describe` 或单个测试有不同分类就自己带：`describe("…", { tags: ["regression"] }, …)`。tag 累加；测试不能去掉文件级 tag。一个文件里测试分属不同组时，在各 `describe` 上打 tag。
- `smoke` 放在少数几个快文件上（全量跑里每个 ≤1s），每个关键旅程一个，比如 worktree（`create-worktree`）、find in files（`find-in-files.test.ts`）、terminal（`terminals`）、SSH reattach（`ssh-reattach`）。`--tags-filter=smoke` 几秒跑完。
- 没有 keep-group tag 的测试是裁剪候选。`npm run test:untagged` 会列出来（预期：没有）。
- 过滤：`--tags-filter="!slow"`、`--tags-filter="regression || contract"`。

## 开发命令

| 命令 | 跑什么 | 什么时候 |
|---|---|---|
| `npm run test:changed` | 受未提交改动影响的测试 | 写代码时 |
| `npm run test:branch` | 受 `origin/main` 以来所有改动影响的测试 | 提交前、推送前 |
| `npm run test:related -- <file>…` | import 了给定源文件的测试 | hook、单个模块 |
| `npm test` / `npm run test:full` | 全部 | 发布（CI 也会跑，见下） |

- 额外的 vitest 参数写在 `--` 后面，比如 `npm run test:changed -- --tags-filter="!slow"`。
- “受影响”（`test:changed`、`test:branch`）= import 图 + 用 fs 读或作为子进程跑被改文件的测试：Svelte 组件源码、`index.css`、`web-svelte/index.html` 和 `public/`、daemon 的 `main.ts`、`wire.ts`、示例 addon、orchestration 插件（`vitest.changed.ts`）。有测试开始读某个仓库文件时，在那里加一行。
- 改到“所有测试都依赖但不 import”的文件（`package.json`、lockfile、`tsconfig*.json`、`vitest.*.ts`、`packages/*/test/fixtures/**`）会重跑全量（`vitest.config.ts` 的 `forceRerunTriggers`）。
- `test:related` 只跟 import 图（不读 `vitest.changed.ts`）；发布时的全量跑会补上图与行清单漏掉的。
- 发布前全量：在 release commit 前跑 `npm test`。没有受影响测试的改动（只改文档）不跑任何测试并说明。

## CI

`.github/workflows/tests.yml`（GitHub Actions，Node 22，无 secrets）把检查拆成并行 job：

- `typecheck`：`npm run typecheck`。
- `test` matrix：按 Vitest project 和 shard 拆分：`node` 2 shards、`web` 1、`web-svelte` 3 shards。每个 job 用 `--project` + `--shard` 只跑自己那份；PR 带 `--changed origin/<base>`（和 `test:branch` 同样的选择，diff 里有 `forceRerunTriggers` 文件——包括 workflow 文件本身——就各自跑全量），`release-*` 分支、`v*` 标签和手动触发跑全量。
- 缓存：`actions/setup-node` 按 `package-lock.json` 缓存 npm 下载（`npm ci --prefer-offline --no-audit --no-fund`）；`vitest.config.ts` 开启 `fsModuleCache`，CI 用 `actions/cache` 缓存 `node_modules/.vitest-cache`（按文件内容、配置和 lockfile 寻址，跨运行复用编译后的测试模块）。
- 每个测试 job 的 worker 数仍用 `vitest.config.ts` 默认值（4-vCPU runner 上 2 个；见 `tests.yml` 注释，满核会让事件循环卡顿并触发 15s 超时）。

| 触发 | 跑什么 |
|---|---|
| Pull request | `typecheck` + 各 project/shard 的受影响测试 |
| 推 `release-*` 分支、`v*` 标签、手动 | `typecheck` + 各 project/shard 的全量测试 |

没有夜间全量。E2E（`npm run e2e`）不进 CI。

## Side 与多机回归门禁（ADR-0048）

- **Hub 本机零回归**：
  - `packages/daemon/test/sides.test.ts` 钉住 `session.list` 缺省与 `{ side: "local" }` 的结构、项目顺序、`version` / delta 行为，以及无跨 Side 合并、无缓存列表、隔离查询；
  - `packages/daemon/test/side-tui.test.ts` 覆盖 Hub 本机 `tui.create` / `tui.attach` / `tui:<local>` terminal 在配置 Side 时仍留在 Hub；Hub 本机的 Side panel / Bottom panel / Tool view / Databases / Open Project / 设置由既有 `packages/web-svelte/src/shell/app-core|app-panels|app-docks|app-tool-view|app-tabs|machine-pages.svelte.test.ts`、`chrome/sidebar.svelte.test.ts`、`git/open-project*.svelte.test.ts`（Open Project 跟随侧栏 Side、无独立 Side 选择器）、`databases/databases-panel|project-databases-panel.svelte.test.ts`、`chrome/project-settings-dialog.svelte.test.ts` 与 `packages/daemon/test/settings.test.ts` / `project-overrides.test.ts` 覆盖，既有测试不删不弱化；
  - 升级迁移：`packages/daemon/test/tui-session/registry.test.ts` 与 `manager-restart.test.ts`（旧 TUI 记录迁移与恢复）、`projects.test.ts`（旧 projects.json / seed）、`settings.test.ts`（已删段丢弃、labels / project overrides 保留）、`sides.test.ts`（旧 `sides.json` 数组 / `attached` 记录保留为 Configured Side、未保存候选隐藏）、`side-discovery.test.ts`（Remove Side 保留 Hub labels / overrides 与该 Side 上的数据）；
  - Side 失败 / 离线 / schema 不匹配不影响 Hub 本机的断言在 `sides.test.ts`、`side-tui.test.ts`、`side-discovery.test.ts` 中覆盖。
- **发现与握手**：`side-handshake.test.ts`（`HANDSHAKE_SCRIPT` / `parseHandshake` / 指纹与 Self 判定）、`side-discovery.test.ts`（Hub WebSocket + `createSides` seam：`side.discover` 只在 Settings 触发、Self 清除 saved/attached、同指纹别名合并、不可达隐藏、`side.check` 缺 tmux / 无受支持 CLI blocked、单 CLI 缺失不阻塞、旧 schema 提示更新、Add / Retry / Update、Remove 与重新添加）、`side-check.test.ts`（`checkScript` 只读约束、`parseCheck` 的 `tmux` / `clis` 事实、`verdictOf` 的 `tmux_missing` / `cli_missing` 与消息、HTTP / WS `side.check`）。
- **隔离与按 Side 拉取**：`side-routes.test.ts`（所有 `ClientMessage` 类型路由 contract：`session.list` / `databases.*` 为 `named`，`side.*` 为 `hub`，TUI / terminal / workbench 路由）、`sides.test.ts`（per-target 列表、claim / contested、`unknown_side` / `side_not_ready`、显式 side 不回落、`side_conflict`、事件过滤与 push side、`fs.media` / `fs.htmlPreview` 代理、旧 saved 迁移）、`side-frame-compat.test.ts` / `side-frames.test.ts`（schema `[2,2]`、帧与 push side 解析、`db` 帧校验）、`packages/web/src/side-info.test.ts`（`agent-deck.sidebarSide` 独立键、Hub 标签、`usableSides`）、`tabs.test.ts`（`agent-deck.tab-meta` 快照与 `agent-deck.tabs` `string[]` 兼容）、`drafts.test.ts`（`new` / `new:<side>` 草稿隔离）、`side-info.test.ts` / `side-client.test.ts` / `editor-store.test.ts`；web-svelte：`components/app/side-list.svelte.test.ts`（侧栏 / Tool view 共用的扁平 Side 列表）、`app-core.svelte.test.ts`（Side selector、记住选择、离线回落、按目标隔离列表）、`side-session.svelte.test.ts`（本机与多个 Side 的 tab、离线遮罩 / Retry / 恢复、通知点击 side）、`side-panel.svelte.test.ts`、`app-tabs.svelte.test.ts`、`notify-app.svelte.test.ts`、`settings-dialog.svelte.test.ts`（Settings Add 发现 / 刷新后预检查候选、tmux / CLI facts、blocked 禁用 Add、alias 切换检查）、`machine-pages.svelte.test.ts`、`app-tool-view.svelte.test.ts`。
- **Side 会话与工作台**：`side-tui.test.ts`（Side 上 TUI 生命周期、attach / `tui.attach.result`、Transcript / prompts / context、外部与 Missing-cwd Resume、`tui:<sessionId>` terminal input / resize 归属 `(side, sessionId)`、媒体代理 HTTP 字节、Side 上传、hooks / push side、settings 同步）、`side-panel-routing.test.ts`（Files / History / Changes / Git / Worktree / Work 显式 side、同路径冲突、仓库父目录、离线 / 未知 side）、`side-panel.svelte.test.ts`、`side-session.svelte.test.ts`（Side panel / Bottom panel / Shell Terminal / Project Databases 跟随 active tab）、`terminal-panel.svelte.test.ts`（Side Shell Terminal 与 `TerminalInfo.side`、重连 / Retry）、`addon-log.svelte.test.ts` / `app-panels.svelte.test.ts`（Addon init `side` / `cwd`、addons 仍 Hub-only）、`databases.test.ts`（Side 来源发现、Hub endpoint 命名空间键、`db` 帧中继、连接 / Forget / 根目录过滤 / Remove Side 与 Self 清理 Hub endpoint、Remote browser）、`databases-panel.svelte.test.ts` / `project-databases-panel.svelte.test.ts`（Tool view 与 Project Databases 跟随 Side）。
- **测试层次**：daemon 单测 / 集成测试用进程内或 scripted Side（`createDaemon` + `createSides` + `runSide` / 真实 WebSocket / 临时目录）覆盖握手、Self、路由、流式帧、媒体代理与数据库中继，不启动真实 SSH / Docker Side；web-svelte 组件测试用 fake daemon 覆盖 Side selector、隔离列表、Settings Add / Remove / Retry、离线遮罩、pane / dock / Tool view / Databases；E2E 只保留关键旅程（见下）。

## 关键用户旅程（E2E 范围）

TUI-only（ADR-0011）：一个 Session 是 TUI Session，或只读的 External terminal conversation。

1. TUI Session 生命周期：开会话、在终端里输入、看状态、重启/关闭，daemon 重启与浏览器重连后恢复。
2. TUI 旁路：只读 Transcript 面板和 Permission Card 跟 Claude CLI 保持同步。
3. External terminal conversation：只读列出、能打开 Transcript，没有 CLI 占用时 Resume 收编；Delete 隐藏会话且不可恢复。
4. Changes：看 diff、commit、rollback。
5. Git：切分支、stash、解冲突、graph 操作。
6. Worktree：创建、打开、删除。
7. Files：在 Files tab 点击文件，在文件弹窗打开、编辑文件与 find/replace。
8. Terminal：开 Shell Terminal 并跑一条命令。
9. SSH host side：attach、reattach、断线后存活。
10. 窄布局（390×844）：上述旅程仍可用（Main area 保持 Session，pane 走 Pane sheet）。
11. Side 会话与隔离（ADR-0048）：`side-key-journey.feature` 覆盖 Settings › Sides 只读握手过滤失败别名 / 无受支持 CLI blocked / 添加并运行 Side、Side 上新建 TUI Session 并输入输出（CLI stub，无需真实 Claude 登录）、按 Side 隔离的侧栏列表与 Hub 本机会话回归；`ssh-side.feature` 覆盖 SSH Side 项目 Files / Changes / Terminal 与登录 profile PATH；`ssh-side-survive.feature` / `ssh-side-reattach.feature` 覆盖 Side 断线重连与 Hub 重启重附着。Side tab 离线遮罩 / Retry 与代码级行为由 `side-session.svelte.test.ts` 等组件测试覆盖。

映射不到这些旅程的场景移到单测或删掉。票据里不属于这些旅程的验收标准由 UI tester 的实跑与截图验证；它的 scenario 在提交前删掉。
