# ADR-0016：Skills 拥有 Spec / Tickets / Artifacts，Daemon 只提供通用产物视图

- 状态：accepted（2026-12-23 盘问确认）
- 日期：2026-12-23
- 关联：[CONTEXT.md](../../CONTEXT.md)、[DESIGN.md](../architecture/overview.md)；`docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`；沿用 ADR-0012（多 CLI）与 ADR-0015（整机文件系统信任边界）
- 修订：Spec 在 GitHub tracker 下的存储形态与识别规则由 [ADR-0035](0035-github-spec-issue-signature.md) 修订；第 2 条中“Spec 文件固定为 `.scratch/<feature-slug>/spec.md`”的表述不适用于 GitHub tracker；第 5 条中“不自动编辑 issue 正文”的 GitHub 写操作限制由 [ADR-0036](0036-github-ticket-title-body-edit.md) 放宽（允许用户从 Tickets 面板编辑标题和正文）

## 背景

Matt Pocock 的 skills 把功能工作流固定为：`grill-with-docs` → `to-spec` → `to-tickets` → `implement-spec`。这些 skills 在 Claude Code、Codex 和 Pi 上都可用，但每个 CLI 对 “plan” 和 “Artifact” 有自己的私有表示：Claude 有 plan mode 与云端 Artifacts，Codex 有 plan，Pi 有独立会话目录。若 Daemon 去解析某个 CLI 的 plan、transcript 或云端 Artifact，功能就会绑死在单个 CLI 上，也无法在换 CLI 后继续同一份工作。

因此需要一个 CLI 无关的通用层：流程和产物格式由 skills 定义，Daemon 只按目录约定读写文件、按 Project 已配置的 issue tracker 读写 Ticket，并把结果展示在 UI 中。

## 决策

1. **流程只有一个来源：Matt Pocock skills。**`grill-with-docs`、`to-spec`、`to-tickets`、`implement-spec` 负责提问、写 Spec、拆 Ticket 和实现；Daemon 与 UI 不重新实现流程，也不解析 CLI 的私有 transcript、plan 文件或 hook 来推断阶段。
2. **Plan 映射为 Spec。**用户可见的 “Plan” pane 改名为 **Spec**；内部 pane id 继续用 `"plan"`，避免迁移已有布局与 URL hash。CLI 原生的 `plan mode`、`ExitPlanMode` 等名称保持不变。本地 tracker 与未配置 tracker 时 Spec 文件为 `.scratch/<feature-slug>/spec.md`；GitHub tracker 下 Spec 是 `/to-spec` 发布的 GitHub issue（见 ADR-0035）。
3. **Artifacts 映射为 Tickets，HTML 发布物仍叫 Artifact。**`to-tickets` 的输出是一个个垂直工作单元的 **Ticket**，每张 Ticket 是一个文件：`.scratch/<feature-slug>/issues/<NN>-<slug>.md`。HTML 发布物叫 **Artifact**：Claude Artifact 与本地 `.scratch/**/*.html` 在同一个 Artifacts pane 中共存，并标明来源。两者不是同一个概念。
4. **Ticket 存储由 Project 的 issue tracker 决定，不写死。**Daemon 读取 `docs/agents/issue-tracker.md` 与 `docs/agents/triage-labels.md`：配置为 GitHub 时通过 `gh` 读取与更新 issue，仓库在运行时从 `origin` 解析；配置为本地 Markdown 时读写 `.scratch`；没有配置时只用 `.scratch`。任何情况下都不硬编码仓库名。
5. **GitHub 写操作限定为 claim / close / status 标签与标题/正文编辑。**`claim` 是 `gh issue edit <n> --add-assignee @me`；`close` 是 `gh issue close`；`status` 只增删 canonical triage 标签；用户从 Tickets 面板编辑标题和正文时是一次 `gh issue edit <n> --title … --body-file -`（ADR-0036）。只读其它字段，不自动编辑 issue 正文、不代替 `implement-spec` 评论，也不改写验收复选框。
6. **`.scratch` 只改结构与勾选，不动正文。**写操作仅替换 `Status:` 行与切换验收 `- [ ]` / `- [x]`；`Blocked by:`、正文和 `## Comments` 由 skills 维护。Ticket 的解析是容错的：缺少 `Status:` 视为 open，缺少 `Blocked by:` 视为无阻塞。
7. **Frontier 是派生状态，不落盘。**未完成、所有未完成 blocker 已关闭/解决、且未 claim 的 Ticket 才是 frontier。GitHub 优先使用 native issue dependencies；`gh` 版本不支持该字段时降级读取正文里的 `Blocked by:`，再退化为无法判断阻塞的提示，绝不伪造阻塞关系。
8. **Tracker 不可用必须显式降级。**`gh` 未登录、没有 `origin`、请求失败或没有权限时，`spec.list` 与 `tickets.list` 返回 `tracker.available = false` 与原因，并同时返回 `.scratch` 的 Specs / Tickets；`spec.list` 标记 `fallback: true`，`tickets.list` 标记 `source: "scratch"`、`fallback: true`。UI 必须展示原因，不能把降级结果伪装成 GitHub 数据。
9. **Spec / Tickets / Artifacts 按 Project cwd 作用域。**它们属于当前 checkout 的 Project，不按 Session 过滤，也不跨 worktree 合并；每个 worktree 看到自己的 `.scratch` 与自己的 `origin`。同一 Project 的多个 Session 打开同一份视图。
10. **Artifact 预览复用现有安全链。**本地 HTML 只通过现有 `fs.htmlPreview` 打开，继续使用 allowlist / symlink 校验、16 MiB 上限、CSP 与 sandbox iframe；不新增 `artifact.preview` 消息，也不做云端 Artifact 存储。
11. **不引入 Daemon 持久化 store。**状态全部来自 `.scratch`、GitHub 与现有 Session 数据；Daemon 不维护额外的 Spec / Ticket / Artifact 数据库，重启后重新扫描即可。
12. **不改写用户已安装的 skills。**实现位于本仓库的 Daemon / protocol / UI；`/home/sakura/.agents/skills` 只作为约定参考，不在运行时读取或修改。
13. **不嵌入 Plannotator。**标注、评审等能力继续由外部 skills / Plannotator 自行提供，本功能只展示通用产物。

## 被拒绝的方案

- **让 Daemon 解析 Claude Code 的 plan mode 或云端 Artifact**：只能服务一个 CLI，Codex 与 Pi 无法使用；会形成第二套私有流程，并违反 “skills 是唯一来源”。
- **把 Plan 重命名为一个全新内部 pane id**：需要迁移布局、已保存 tabs、URL hash 和快捷键；用户可见改名已经满足需求，内部 id 保留成本更低。
- **把 Ticket 存在 Daemon 的 SQLite/JSON store**：与 `to-tickets` 直接写 `.scratch` 或 GitHub 的行为重复，产生双写和合并冲突。
- **GitHub 写操作扩展到任意字段或关闭验收项**：越权修改 skill 产出的内容，难以审计；标题与正文编辑已由 ADR-0036 作为受控例外放宽，其它字段仍保持 claim / close / status 三类。
- **把 Artifact 做成云端发布服务**：当前用户无法使用 Claude 账号，且引入存储、鉴权与分享链接，超出 “本地 HTML 预览” 的需求。
- **新增 `artifact.preview` 协议**：现有 `fs.htmlPreview` 已有完整校验链，复制一份会扩大安全面。
- **把 Spec / Tickets 按 Session 隔离**：同一 Project 的不同 Session 会看到不同的 Spec/Ticket 列表，与 “Project 级产物” 的语义冲突。
- **跨 worktree 合并 Ticket**：不同分支的 `.scratch` 与 tracker 状态不同，合并会展示不存在的阻塞关系。

## 后果

- `.scratch` 的目录约定成为对外契约：`.scratch/<feature-slug>/spec.md` 与 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`。移动或改名需要新协议与迁移。
- 新协议消息为 `spec.list`、`spec.read`、`tickets.list`、`tickets.read`、`tickets.update`、`artifact.list`，全部按 `cwd` 路由到拥有该路径的 Side。
- UI 新增三处 `work` 面板：Spec、Tickets、Artifacts；`plan` 的可见文案改为 Spec，但布局与内部 id 不变。
- Ticket 写入必须保证 `.scratch` 目录不是符号链接、文件在 `realpath` 之内且不超 1 MiB；写操作失败返回明确错误码，不能悄悄忽略。
- 测试必须覆盖：`.scratch` 解析与写回、symlink 逃逸拒绝、frontier 计算、GitHub 依赖字段降级、`gh` 失败/无 `origin` 的 fallback、写操作白名单、Artifact 扫描仅限当前 checkout，以及 `spec.list` / `tickets.list` / `artifact.list` 的 Project 作用域。
- 若未来要让 skill 产物在 Session 之间实时同步，需要额外约定文件监听；本 ADR 不引入。

## 证据

- 2026-12-23 盘问确认：Plan → Spec 的可见改名（内部 id 保留）、Ticket 与 Artifact 的区分、`.scratch` 文件布局、tracker 配置来源、GitHub 写操作范围、unavailable 回退、Project cwd 作用域、复用 `fs.htmlPreview`、不嵌入 Plannotator、不做云端 Artifact、不新增 Daemon store。
- `packages/daemon/src/work-scratch.ts`：`.scratch` 根目录与文件的 lstat / realpath / 大小校验，Spec 与 Ticket 解析及最小写回。
- `packages/daemon/src/work-tracker.ts`：从 `docs/agents/issue-tracker.md` 识别 tracker，从 `origin` 解析仓库，GitHub 读写与降级。
- `packages/daemon/src/work-artifacts.ts`：仅扫描当前 checkout 的 `.scratch/**/*.html`，跳过 symlink 与超过 `ARTIFACT_PREVIEW_MAX` 的文件。
- `packages/daemon/src/area-work.ts`：六个 `spec.*` / `tickets.*` / `artifact.list` handler 与 fallback 语义。
