# 参与开发

先读 `AGENTS.md`（项目是什么、仓库地图、约定）和 `CONTEXT.md`（术语）。

## 环境

- Node.js 22+
- tmux 3.2+（TUI Session 和它的大部分测试都需要）
- `git`
- 按需：`claude` / `codex` / `pi` CLI（只有跑 E2E 才真的需要 Claude CLI）

```sh
npm install
npm run build        # 构建 Web 应用（@agent-deck/web-svelte）
npm run dev          # daemon（tsx watch）+ web（vite）一起跑
npm start            # 从源码跑 daemon（会先 build）
```

## 常用检查

```sh
npm run typecheck                      # 所有 workspace（含 svelte-check）
npm run test:changed                   # 受未提交改动影响的测试（开发时）
npm run test:branch                    # 受 origin/main 以来改动影响的测试（提交/推送前）
npm run test:related -- <file>...      # import 了这些源文件的测试
npm test                               # 全量（发布前）
npm run e2e                            # 端到端；真 daemon + 真 Claude CLI，不进 CI
```

测试规则、tag（`// @module-tag user-visible|regression|contract`）和关键旅程在 `docs/testing.md`。

## 改动流程

1. 先看 `docs/adr/` 和 `docs/architecture/` 里相关的决策和设计；术语用 `CONTEXT.md` 里的词。
2. 行为改动 → 改测试（先找已有测试并扩展）→ 改文档（受影响的 `docs/` 文档、`CONTEXT.md`；有取舍就加一条 ADR）。
3. 提交 / 推送前跑 `npm run typecheck` 和 `npm run test:branch`。
4. PR 描述按 `.github/pull_request_template.md` 写：用户看到什么、每张新测试覆盖的风险。
5. 推送前扫描新增行里的内部/个人数据（仓库是公开的）：

```sh
git diff origin/main...HEAD | grep '^+'
```

去掉内部主机名/URL、密钥、真实人名/邮箱/用户名、家目录路径、IP、token；中性值用 `example.com`、`acme.atlassian.net`、`proj/repo`、`alice@example.com`。

## 版本与本地发布

不发布 npm 包，只做本机发布：

```sh
node scripts/release-local.mjs                 # patch 版本号 +1，构建、打包、npm install -g
node scripts/release-local.mjs --bump minor    # 或 major
node scripts/release-local.mjs --no-bump       # 只构建、打包、安装当前版本
node scripts/release-local.mjs --no-install    # 只打包（tarball 留在临时目录）
```

版本号在 `packages/agent-deck/package.json`，锁文件里的 workspace 条目跟着改；脚本不提交任何东西。发布前更新 `CHANGELOG.md`，并跑一次 `npm test`。

## 仓库结构（简）

| 路径 | 内容 |
|---|---|
| `packages/daemon/` | Daemon 源码与测试 |
| `packages/protocol/` | 线上类型与共享逻辑 |
| `packages/web-svelte/` | Web 应用（Svelte 5） |
| `packages/web/` | 纯 TS 逻辑包（i18n、layout、theme、shortcuts 等） |
| `packages/addon-sdk/` | addon SDK（`agent-deck-addon.js` / `.d.ts`） |
| `packages/e2e/` | Playwright BDD 端到端 |
| `packages/agent-deck/` | 可安装包（`bin/agent-deck`）与构建脚本 |
| `docs/` | 架构、参考、ADR、agent 约定、测试策略 |
| `scripts/` | 本地发布与一次性迁移脚本 |
| `plugins/` | 本仓库的 Claude Code 插件 |

## 文档约定

- 文档用中文；标识符、协议字段、术语保留英文。
- `CONTEXT.md` 只放术语（一到两句、不写实现细节）；实现细节放 `docs/architecture/`；操作步骤放 `docs/reference/`。
- ADR 放 `docs/adr/`，编号递增；只记录难以回退、有真实取舍的决策，可以只有一段。
- `docs/agents/issue-tracker.md` 被 daemon 运行时读取（`packages/daemon/src/work-tracker.ts` 按其中的 `gh issue` / `GitHub issues` / `.scratch` / `local markdown` 判断 tracker 类型；`triage-labels.md` 的 5 个标签名对应代码里的 `TRIAGE_ROLES`）——改这两份文件时保留这些 token。
