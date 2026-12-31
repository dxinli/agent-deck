# ADR-0040：Missing-cwd Session 与 Missing worktree

- 状态：accepted（2026-12-29）
- 关联：[CONTEXT.md](../../CONTEXT.md)、[ADR-0018](0018-transcript-is-the-only-session-store.md)、[ADR-0034](0034-delete-hides-conversations.md)、`docs/architecture/sessions.md`

## 背景

清理 worktree（或删掉其它工作目录）之后，原本在那个目录里跑的会话失去了归属：

- 已删除的 worktree 以顶层 Project 的形式出现在侧栏，和真实项目并列，而不是挂在它原本的 Project 下；
- 这些会话点 Resume 被 `cwd_not_allowed` 拒绝，恢复不了；
- cwd 已删除的 External terminal conversation 也按 `allowed(cwd)` 被整个过滤掉，从列表里消失；
- 而 CLI 自己其实能恢复，只是 agent-deck 没把这条路打通。

三家 CLI 在 cwd 已删除时的行为（2026-12-29 核对的版本）：

- **Codex 0.180**：启动/恢复命令用 `cd <cwd> && codex --no-daemon resume -C <cwd> <id>`，`-C` 指定恢复时的工作目录；交互 picker 的 `--all` 也能看到全部会话。目录不存在时通过 `-C <D>` 在所选目录恢复。
- **Claude Code 2.1.358**：Transcript 在 `~/.claude/projects/<encoded-cwd>/<id>.jsonl`；在所选目录执行 `claude --resume <id>` 能继续会话，CLI 自己会显示 “worktree 已不存在，在当前目录继续” 的提示，agent-deck 不重复造提示。换目录后新记录记新 cwd，并追加 `relocated` / 清 worktree binding；旧 transcript 仍在原 cwd 编码目录下，因此要按 `cliSessionId` 跨目录查找。
- **Pi 1.12.0**：`pi --session <transcript 的 jsonl 绝对路径>` 会触发 Pi 原生三选一（Continue in `<cwd>` / Fork into `<cwd>` / Cancel）；只传 id 只会问 fork，不够。Continue 保留同一 `cliSessionId`（transcript header 保持旧 cwd）；Fork 产生新 `cliSessionId` 与新 transcript 文件（header cwd = 新目录），旧 id 按既有 `/new`、`/fork` 规则进入 `previousCliSessionIds`。

## 决定

1. **缺失的 cwd 不再成为顶层 Project。**`session.list` 不把 cwd 已缺失的路径放进 `projects`。若路径位于某个已打开 Project 的 `<project>/.claude/worktrees/<name>`（按最长 Project 前缀匹配，且只认这条目录约定），就在该 Project 的 `worktrees` 列表里增加一条 `missing: true` 的行（`main: false`，无 branch），并照常带上其下的会话；认不出原 Project 的缺失 cwd（Project 本身也被删了，或 worktree 不在约定的 `.claude/worktrees/` 下）保持独立的兜底分组。`recentProjects` 仍不含这些缺失路径。协议上 `Worktree` 增加可选 `missing?: true`。
2. **External terminal conversation 同样有归属。**cwd 已删除、但最近存在的祖先仍在允许根目录内的 External 对话也照常列出（不再被 `allowed(cwd)` 整个过滤掉），列在对应的 Missing worktree 行下；被外部 CLI 持有期间只读的规则不变（仍不提供 Resume / Delete）。被 Remove 的 Project 及其祖先下的会话不会回来。
3. **侧栏默认隐藏，可切换或过滤器显示。**daemon 照常返回（带 `missing` 标记）；web 侧栏默认隐藏 Missing-cwd Session 与 Missing worktree 行；侧栏选项 Show → Show missing sessions 勾选后与正常会话一起显示（默认不勾选，设置存每浏览器），既有 sidebar 状态过滤器 `@status=missing` 只显示缺失项。classic 布局遵循同样的归属与默认隐藏规则：Missing-cwd Session 归在原 Project 组下，默认不出现，用过滤器显示。Missing worktree 行灰显并标记 Missing，行名用目录名；不提供 New session、删除 worktree、Clean up 操作；Clean up 候选、new-session 可选目录与 `startable` 列表都排除它。
4. **生命周期与既有规则一致。**Remove from list 原 Project 时，其下 Missing worktree 行一并消失（重新打开原 Project 可再次显示，除非该路径被显式移除）；行里的会话被 Resume 走、按 7 天规则过期或 Delete 后，行自然消失。daemon 重启对账后归属与可见性保持不变，升级 seed 不会把缺失路径重新写回打开列表，也不会重新冒成顶层 Project。7 天 prune 规则不变（仍从 `exitedAt` 起算，只删 Session 记录，不碰 transcript）；Delete / dismissed 语义不变。
5. **Resume 换目录。**对 Missing-cwd Session（TUI 或 External）点 Resume 弹目录选择器：候选是已打开的 Project 及其 worktree，默认预填原 Project 根目录。确认目标目录 `D` 后：TUI Session 走 `tui.restart { sessionId, cwd: D }`，External conversation 走 `tui.create { cwd: D, resumeSessionId, cli }`；`D` 必须存在且在允许的 roots 内，启动成功后把记录的 `cwd` 改成 `D`（之后的重启/resume 走正常路径，不再询问目录）。无效的 `D`、或被外部 CLI 持有的会话返回清晰错误。
6. **按各 CLI 的原生方式换目录恢复。**Codex 用 `resume -C D <cliSessionId>`；Claude Code 以 `D` 为启动目录并 `--resume <cliSessionId>`；Pi 用 `pi --session <transcript 的 jsonl 绝对路径>` 触发原生的 Continue / Fork / Cancel 三选一。Pi 选 Fork 视作同一条 TUI Session 的对话切换：新 `cliSessionId` 成为当前对话，旧 id 进 `previousCliSessionIds`，`cwd` 改成 `D`；Cancel/退出则保持 exited，不改 id 与 cwd。
7. **Transcript 按 `cliSessionId` 跨目录定位，且保持只读。**Claude Code 与 Pi 换目录 resume 后仍可能写回原 cwd 目录下的文件（Claude 新记录记新 cwd 并追加 `relocated` / 清 worktree binding；Pi header 保持旧 cwd），因此 transcript 查找从「(cwd, cliSessionId)」放宽为「按 cliSessionId 跨目录找」（Codex 也不再要求 `sameDir`）；同一 cwd 的查找优先级与行为不变。Transcript 仍然只读：不改写、不移动、不删除、不重命名 CLI 的 JSONL。
8. **不提供捷径。**不做“重建原 worktree”的快捷恢复（需要原路径时用 Create worktree 同名分支重建后再 Resume）；不把 Missing-cwd Session 恢复到另一个 Side 的目录；不新增 agent-deck CLI 命令行里的 resume 交互。

## 被拒绝的方案

- **继续把缺失 cwd 作为顶层 Project 展示（旧 fallback）**：清理 worktree 后 Project 列表被历史残留塞满，已删除的 worktree 看起来像真实项目。改为按 `.claude/worktrees/<name>` 约定挂回原 Project，只有认不出的才留兜底分组。
- **自动重建 worktree 或合成目录**：会在 git 里制造用户没要求的状态，也可能与同名分支/目录冲突；需要原路径时用 Create worktree 同名分支重建更可控。
- **修改、搬运或删除 transcript，或只改 agent-deck 记录里的 cwd 而不按 CLI 原生方式 resume**：违反 Transcript 只读不变量，且 CLI 记录的会话目录与 agent-deck 记录不一致会导致找不到历史；应保留 transcript 并用 CLI 自己的换目录恢复能力。
- **继续用 `cwd_not_allowed` 拒绝 Resume**：用户无法恢复清理 worktree 前的工作；改为目录选择器 + 校验目标目录 `D`。
- **Pi 只传 id 或用 `--resume`**：Pi 只会问 fork，无法选 Continue；必须传 transcript 的 jsonl 绝对路径触发 Continue / Fork / Cancel，并把 Fork 处理为同一 TUI Session 的对话切换（旧 id 进 `previousCliSessionIds`）。
- **默认一直显示缺失项，或永远隐藏不可见**：一直显示会塞满侧栏；永远隐藏则用户无法找回会话。采用默认隐藏，可通过侧栏选项 Show missing sessions（显示全部会话）或 `@status=missing` 过滤器（只显示缺失项）找回。
- **Resume 自动选目录或允许已打开 Project 之外的目录**：默认目录与候选目录都应来自用户已知的已打开 Project 及其 worktree；选到别处前应先 Open 成 Project，目录无效时明确报错。

## 后果

- **协议与列表**：`Worktree` 增加可选 `missing?: true`；`session.list` 的 `projects` 只保留存在且已添加的 Project，缺失 worktree 路径进入所属 Project 的 `worktrees`；认不出的缺失 cwd 是独立兜底分组；`recentProjects` 排除缺失路径。Remove 原 Project 连带隐藏其 Missing worktree 行；重启对账/seed 不会把它们变回顶层 Project；7 天 prune 与 Delete / dismissed 保持原样。
- **侧栏**：Missing worktree 行灰显/标记、无 New session / 删除 worktree / Clean up 操作；Clean up 候选、new-session 可选目录、`startable` 都排除它。Missing-cwd Session 与 Missing worktree 行默认隐藏；侧栏选项 Show missing sessions 勾选后与正常会话一起显示，`@status=missing` 过滤器只显示缺失项；classic 布局同样归属原 Project 且默认隐藏。
- **Resume 与 Transcript**：Missing-cwd Session 的 Resume 先选目录 `D`，再按 CLI 原生命令恢复并把记录 `cwd` 改为 `D`；Transcript 查找放宽为按 `cliSessionId` 跨目录（同 cwd 优先级不变），仍只读。
- **测试与文档**：daemon `session.list` 真实 socket 测试覆盖归属、External 缺失行、Remove/重开、重启与 prune；sidebar 组件测试覆盖默认隐藏、Show missing sessions 开关、过滤器显示、classic、灰显与操作禁用；Clean up 与 new-session 测试覆盖排除缺失行；`CONTEXT.md` 与 `docs/architecture/sessions.md` 同步术语与行为。

## 证据

- `packages/daemon/src/server.ts`：`missingInRoots`、`missingWorktreeOf`、`listNow`（缺失 worktree 归属、External 缺失会话、`recentProjects` 排除、seed 过滤、Remove 后隐藏）。
- `packages/protocol/src/wire.ts`：`Worktree.missing` 与 `ListResult` 的 `projects` 注释。
- `packages/web/src/sessions.ts`：`groupByCwd`（Missing worktree 行/会话默认隐藏与 `@status=missing`）、`removableWorktree`；`classicGroup` 沿用过滤后的行。
- `packages/web/src/session-filters.ts`：`STATUS_VALUES` 增加 `missing` 与标签文案；`packages/web/src/i18n/{en,vi}/sidebar.ts`。
- `packages/web/src/cleanup.ts`：`cleanupCandidates` 跳过 `missing` 行。
- `packages/web-svelte/src/chrome/sidebar.svelte`：Missing worktree 行灰显/标记/无操作；`packages/web-svelte/src/shell/app-send.svelte.ts` 的 `startable`、`packages/web-svelte/src/composer/new-session-tab-new-session.svelte` 的 `runIn`、`packages/web-svelte/src/shell/app-commands.svelte.ts` 的 Clean up 可用性都排除缺失行。
- 测试：`packages/daemon/test/tui-server.test.ts` 的 “a TUI Session whose cwd disappeared” 套件；`packages/daemon/test/tui-session/manager-reconcile.test.ts` 的 prune 用例；`packages/web-svelte/src/chrome/sidebar.svelte.test.ts` 的 missing worktrees 套件；`packages/web-svelte/src/git/cleanup-dialog.svelte.test.ts`；`packages/web-svelte/src/shell/new-session.svelte.test.ts`。
- 2026-12-29 核对 CLI 版本：Codex 0.180、Claude Code 2.1.358、Pi 1.12.0；对应行为见“背景”。
