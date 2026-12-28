# ADR-0035：以 `/to-spec` 正文模板识别 GitHub Spec issue

- 状态：accepted（2026-12-29）
- 关联：修订 [ADR-0016](0016-skills-own-spec-tickets-artifacts.md) 中把 Spec 固定为 `.scratch` 文件的表述；[CONTEXT.md](../../CONTEXT.md)、`docs/agents/issue-tracker.md`

## 背景

Project 的 issue tracker 是 GitHub 时，`/to-spec` 把 Spec 发布为普通 GitHub issue，`/to-tickets` 产出的 Tickets 也是同一仓库里的 issue；两者都只打 `ready-for-agent`，triage 标签词汇没有 spec/ticket 类型角色，且已安装的 skills 不能被改写。结果是 Spec issue 无法靠 label 区分：它既不会出现在 agent-deck 的 Spec 列表，也会混进 Tickets 列表。

同时，术语表与 ADR-0016 把 Spec 固定描述为 `.scratch/<feature-slug>/spec.md`，与 GitHub tracker 下 `/to-spec` 的真实输出不一致。需要一种不新增 label、不改已安装 skills、也不需要迁移存量 issue 的识别方式，并明确其取舍与同步点。

## 决定

1. **仅 GitHub tracker 按正文模板识别 Spec issue。**issue 正文行首同时包含 `/to-spec` 模板的三个二级标题 `## Problem Statement`、`## Solution`、`## User Stories`（允许标题行尾空白）才是 Spec；缺少任一标题、ticket 模板或普通 issue 都不是 Spec。判定只读正文，不使用 label，不依赖 sub-issue/parent 关系，也不使用 `wayfinder:map`。
2. **不新增 label，不改已安装 skills。**`/to-spec` 与 `/to-tickets` 共用 `ready-for-agent`，triage 标签词汇没有 spec/ticket 类型角色；新增类型 label 需要改所有已安装 skills 并给存量 issue 补标。现有 GitHub Spec issue 正文已带这三个标题，无需补标或迁移，原有 `ready-for-agent` 保留不动。
3. **Spec 存储按 Project 的 issue tracker 决定。**GitHub tracker 下列表为 GitHub Spec issue 与本地 `.scratch/<slug>/spec.md` 的并集：GitHub Specs 在前（open 在 closed 前，同状态按 issue 编号从新到旧），`.scratch` Specs 按 slug 排序。local / none tracker 只返回本地 Specs 且不访问 GitHub。GitHub tracker 不可用时仍返回本地 `.scratch` Specs，不把失败当成完整的 GitHub 数据。`spec.list` 的 `tracker` 沿用 `TrackerState`，并以 `fallback` 标记是否只列出了本地回退结果：GitHub 正常时 `available=true`、`fallback=false`；不可用时 `available=false` 带原因、`fallback=true`；local / none 时 `fallback=false`。Spec 面板显示 tracker 状态、不可用原因与降级提示，同时仍可列出并读取本地 Specs。
4. **GitHub Spec 只读。**`spec.read` 接受 `.scratch` 的 `path` 或 GitHub 数值 issue `id`（二选一）：本地路径保持原有 allowlist、lstat/realpath 与大小校验；GitHub 读取前再次验证正文仍匹配模板，不存在或不再匹配返回 `not_found`，只返回正文（不含评论），不修改 issue 任何字段。面板只读渲染 Markdown，不提供编辑、评论、claim、close 或 status 操作。
5. **Tickets 复用同一签名排除 Spec issue。**GitHub tracker 下 Tickets 列表过滤正文匹配签名的 issue；`tickets.read` 与 `tickets.update` 对 Spec issue 返回 `not_found`，且更新前不发出任何 GitHub 写操作。`.scratch` Spec 与 Ticket 的目录边界保持不变。

## 被拒绝的方案

- **新增 `spec` label 或在 skills 里打标**：已安装 skills 不能改写；triage 标签词汇没有 spec/ticket 类型角色；存量 Spec issue 还要补标或迁移，无法即时生效。
- **以 sub-issue / parent 关系识别**：普通 Spec issue 没有子 issue，而带子 issue 的 wayfinder map 只是工作地图，会被误判为 Spec。
- **用 `wayfinder:map` 或其它现有 label 排除/识别**：标签语义不等于 Spec 类型，且依赖 wayfinder 工作流。
- **只读 `.scratch/<slug>/spec.md`，忽略 GitHub issue**：与 `/to-spec` 在 GitHub tracker 下的真实行为不一致，用户仍必须切到 GitHub 阅读规格。
- **允许从面板编辑、评论或改 status**：越权改写 skill 产出的 issue，扩大 GitHub 写操作面；只读阅读已满足需求。

## 后果

- **模板耦合**：`/to-spec` 的三个二级标题是唯一签名。模板改名、增删标题时，必须同步更新 `packages/daemon/src/work-tracker.ts` 的正文签名判定、本 ADR、`CONTEXT.md`、`docs/agents/issue-tracker.md` 与相关测试，否则新 Spec 会落入 Tickets，旧 Spec 会被当作普通 issue。
- **身份随正文变化**：某条 Spec issue 的正文被改到不再匹配模板后，下一次扫描会转为 Ticket，`spec.read` 对它返回 `not_found`。若将来需要长期稳定的身份，可另立 ADR（例如 skill 侧显式标记）。
- **无持久化与迁移**：每次从 `.scratch` 与 tracker 重新扫描；不新增 Daemon store，不迁移已有 issue/文件。
- **本地路径行为不变**：`.scratch/<slug>/spec.md` 的读取、allowlist 与路径校验、大小限制与 `fs.changed` 自动刷新保持原样；GitHub Spec 仅接受数值 issue 编号，不接受任意 URL 或文件路径。

## 证据

- `packages/daemon/src/work-tracker.ts`：`isSpecIssueBody`（供 Tickets 排除逻辑复用的正文签名判定）、`listGithubSpecs`、`readGithubSpec`。
- `packages/daemon/src/area-work.ts`：`spec.list` 的并集/排序/本地回退、`tracker` / `fallback` 与 `spec.read` 的 path/id 分支。
- `packages/web-svelte/src/work/spec-panel.svelte`：GitHub Spec 行（编号与 open/closed 状态）、按 id 读取、只读 Markdown 与 tracker 不可用/降级提示。
- 2026-12-29 实现确认：仅 GitHub tracker 生效，签名不依赖 label、父子关系或 `wayfinder:map`。
