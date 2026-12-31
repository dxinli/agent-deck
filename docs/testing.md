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

## Side 与多机回归门禁（ADR-0046，待实现）

- **Hub 本机零回归**：`session.list { side: "local" }` 与改动前的本机列表在结构、排序、version / delta 行为上一致；Hub 本机的 Session 生命周期、Side panel、Bottom panel、Tool view（含本机 Databases）、Open Project、设置、标签、项目 overrides 全部保持原行为，既有测试不删不弱化；升级不丢已有 TUI 记录、tmux 会话、项目与设置；Side 的失败 / 离线 / 协议不匹配不影响 Hub 本机。
- **发现与握手**：候选只通过 Settings 触发；握手检查连通性 + agent-deck 探测 + 机器指纹；Self 过滤（ssh config 指向自己 / 自己所在容器 / 同机不同入口）、候选去重、不可达隐藏、缺 tmux / 没有受支持 CLI 的 blocked、schema 不匹配提示更新；已保存 Side 的迁移与 Remove Side 保留远端数据。
- **隔离与按 Side 拉取**：`session.list { side }` 只返回该节点；侧栏 Side 选择器默认本机（Hub）、按浏览器记住选择；Hub 本机会话只在“本机（Hub）”视图；多 Side tab 共存；New session 草稿与项目列表按节点隔离；不再跨 Side 合并项目 / 会话；不显示离线的假会话 / 缓存列表，打开过的 tab 保留离线遮罩并能重连。
- **Side 会话与工作台**：Side 上 TUI 生命周期（create / attach / transcript / restart / close / rename / delete / image / media）、外部会话 Resume、Missing-cwd Resume、hooks / push side 标记、terminal input / resize 归属 `(side, sessionId)`、显式 side 路由、Addon 上下文、Side Databases（Side 发现 + Hub endpoint 中继）、Tool view 的本机（Hub）/ Side 切换与 Databases 范围。
- **测试层次**：daemon 单测 / 集成测试用假 Side（现有 `scriptedSide` 模式）和真实 socket / 临时目录覆盖握手、Self 过滤、路由、流式帧、媒体代理、数据库中继；web-svelte 组件测试覆盖 Side 选择器、隔离列表、Settings 添加 / 移除 / Retry、离线遮罩；Hub 本机回归以现有测试全量为基线。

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
11. Side 会话与隔离（ADR-0046）：Settings 添加 Side（握手、Self 过滤、缺 tmux / CLI blocked）；在 Side 上新建 / attach / Transcript / 离线遮罩与恢复；按 Side 隔离的侧栏与多 Side tab；Hub 本机会话回归。

映射不到这些旅程的场景移到单测或删掉。票据里不属于这些旅程的验收标准由 UI tester 的实跑与截图验证；它的 scenario 在提交前删掉。
