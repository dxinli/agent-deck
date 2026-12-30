# ADR-0015：整机文件系统与 HOME 终端的 Hub 本机信任边界

- 状态：accepted（2026-12-23 盘问确认）；目录界面导航已由 [ADR-0033](0033-filesystem-parent-column.md) 修订（左侧上一级目录列表、右侧当前目录列表，面包屑承载层级，不再使用递归目录树）
- 日期：2026-12-23
- 关联：细化 [DESIGN.md](../architecture/overview.md) 的 UI 与安全边界；[CONTEXT.md](../../CONTEXT.md)；沿用 GH-1112 的独立文件 tab 只读规则
- 修订：[ADR-0041](0041-session-only-main-area.md) 把 Filesystem 与 HOME Terminal 改为整页 **Tool view**（`/tools/filesystem`、`/tools/home-terminal`），不再作为主区 standalone 标签；独立文件 tab、`Open in tab` 与 pane 分屏移除。第 5、12、14、15、18 条中关于 standalone 标签、独立文件 tab 与 split 配对的承载方式以 ADR-0041 为准：机器文件在 Filesystem Tool view 的页内编辑器打开（roots 外仍只读），Split 只含两个 Session，编辑状态仍按 Side + 规范化路径共享；[ADR-0042](0042-unified-tool-view.md) 再把 Filesystem 与 HOME Terminal 合并进统一 **Tool view**（`/tools`）：Filesystem 是主区域，HOME Terminal 是底部 dock，Side 由页面级选择器切换

## 背景

现有 Files tab 和终端都挂在某个 Session 下，文件访问被 `--roots` allowlist 限制；GH-1112 允许 daemon 本机浏览器通过一次性 grant 打开 roots 外的单个文件，但只读。新的 **Filesystem tab** 要脱离 Session 查看整台机器的目录结构，**HOME Terminal** 要在机器 HOME 启动 shell；同一功能还要通过 Hub 路由到 WSL、Docker 和 SSH Side。

关键事实是：Side 只看到 Hub 转发的虚拟连接，看不到真实浏览器的 socket；如果 Side 把虚拟连接当作本机，任何远程浏览器都能升权。另一方面，Hub 转发的请求已经经过 Hub 对真实浏览器的认证，因此只有 Hub 有判断“真实浏览器是否在 Hub 本机”的信息。

## 决策

1. **访问级别由 Hub 根据真实浏览器连接判定。**只有位于 Hub 本机、经 loopback 连接 Hub 的 **Host-local browser** 才获得整机访问权；Hub、WSL、Docker、SSH 各 Side 都适用这一判定。Tailscale、Relay、其他网络主机，以及物理上在 SSH 目标机上但远程连到 Hub 的浏览器，都是 **Remote browser**，永远只有每台 Side 的 `--roots` 权限。
2. **Hub 在已认证的 Hub→Side 链路上转授本机信任。**Hub 判断真实浏览器是 Host-local browser 后，在转发给 Side 的请求上携带浏览器无法伪造的信任标记；Side 只信任该已认证链路带来的标记。Side 的虚拟连接本身不等于本机，来自真实浏览器连接的伪造标记必须被剥离或拒绝。
3. **Remote browser 降级而不是拿到整机。**Filesystem 入口保留，但只看到该 Side 的 `--roots`，不显示 `/`，不能向上越出 roots，也不自动进入 HOME（除非 HOME 在 roots 内）：多个 roots 时顶层是合成的 Roots 列表，单个 root 直接进入；面包屑从顶层 root 起算且 root 以上不可点击，Up 停在顶层 root（多 root 时可回到 Roots 列表）；HOME 快捷按钮仅当 HOME 位于某个 root 内可用，否则禁用并说明原因。HOME Terminal 只有 HOME 在 roots 内时才可用；否则入口禁用并说明原因。roots 外的路径不返回任何存在性信息：解析后位于 roots 外的符号链接只显示条目和越界标记，不跟随、不显示目标路径。HOME 统一取该 Side 上运行 Daemon 的进程用户主目录（`$HOME` / `os.homedir()` 的解析结果）；无法解析时，Filesystem 对 Host-local browser 退到 `/`、对 Remote browser 退到 roots 顶层，HOME Terminal 禁用并说明原因。
4. **Host-local browser 对整机完整读写。**浏览、编辑保存、新建、重命名、移动、复制、上传、删除都按 daemon 进程的 OS 权限执行，不再逐路径确认。目录列表列出所有真实条目（界面导航见 ADR-0033：左侧上一级目录列表、右侧当前目录列表）：目录通过进入其列表继续浏览，权限内的普通文件和符号链接按解析后的目标打开（删除、重命名等操作作用于链接条目本身），socket、FIFO、设备节点等特殊条目只展示且永不打开；符号链接需显示目标路径并做循环检测。跨 Side 复制沿用目标的可写性判定，跨 Side 移动首版禁用。
5. **整机访问是一种连接能力，不是可累积的目录 grant。**现有 `outsideGrants` 仍只服务独立文件 tab 的 roots 外单文件只读，不会扩展成整目录授权。独立文件 tab（`file:@<side>:<path>`）在 roots 外仍只读且仅 Host-local browser 可打开；Filesystem tab 的页内编辑器则按第 1–4 条可写。
6. **整机访问必须显式指定 Side。**`/` 在每台机器都存在，不能按路径猜测 Side；相关 `fs.*` 与 `terminal.*` 请求必须携带显式 `side`，Hub 只把已校验的信任状态转发到该 Side。
7. **首版只支持 Linux/POSIX Side。**Linux 本机、WSL、Linux 容器与 POSIX SSH 支持 Filesystem 和 HOME Terminal；原生 Windows Side 的入口禁用并说明暂不支持，不做盘符或 UNC 映射。
8. **危险路径与递归搜索采用额外护栏。**`/` 和每个挂载点目录本身不能重命名、删除或移动，只能操作其内部条目；`/proc`、`/sys`、`/dev` 只读浏览并从 find-in-files 排除。find-in-files 与批量 Replace 只搜索显式选中的当前目录，所在目录为 `/` 时禁用并要求先进入子目录，绝不自动对 `/` 递归 grep；递归不进入所选目录下的嵌套挂载点（用户要搜挂载卷时先进入该挂载点再搜），避免误扫网络或容器挂载。跨文件系统移动（`rename` 遇 EXDEV）首版明确拒绝并提示先复制再删除，不静默退化成复制 + 删除。
9. **只取消 roots 外的逐路径授权弹窗，不取消破坏性确认。**删除、覆盖磁盘上已变化的文件、拖拽或粘贴覆盖、跨目录复制或移动仍保留确认；普通新建与保存不弹确认。
10. **Local history 仍只覆盖 allowlisted roots。**roots 内的文件保存继续写现有 Local history；Host-local browser 在 roots 外进行的整机编辑不保存隐藏历史副本。破坏性确认仍按第 9 条保留。
11. **HOME Terminal 只共享自己那组 Shell Terminal，而不是绑定一个页面。**HOME Terminal 页面只列示从该入口创建、带 `home` 归属的 Shell Terminal，同一 Side 的浏览器列示并附着这组；Session 终端面板保持按 cwd 列示但排除 `home` 组（Session cwd 恰好为 HOME 时也不串台）。关闭页面只 detach，只有显式关闭某个 shell 才结束它。Shell Terminal 继续是 Daemon 进程内存中的实体，Daemon 重启即结束；首版不引入 tmux 或其他持久化。
12. **Side 选择不改变已有页面的身份。**页面标题中的 Side 下拉列出所有已配置 Side；暂时不可用的 Side 显示状态并禁用，且不隐式启动。已打开的 standalone 页面在所涉 Side 暂不可用时保留标签与状态/重试入口，恢复后回到原目录；只有从配置中移除 Side 才清理它的 standalone 标签。选择另一 Side 时，只打开或聚焦目标 Side 已有的标签，保留当前 Side 的标签与 HOME Terminal shell，不原地替换身份。
13. **批量 Replace 与 find-in-files 同边界。**Replace 只在显式选中且非 `/` 的目录内执行，保留预览与确认；`/` 时禁用，绝不提供整机替换。
14. **Split 仍以 Session 为锚点。**每个 split 至少包含一个 Session；Filesystem、HOME Terminal 和独立文件 tab 这些 standalone pane 可以作为普通主标签打开，也可以与一个 Session 并排，但不能由两个 standalone pane 单独组成 split。这样保持当前“活动标签决定当前会话”、dock 隐藏和关闭标签的现有语义。
15. **编辑器状态以 Side + 规范化路径为身份。**同一 Side 的同一文件在 Session Files tab、文件弹窗、Filesystem tab 与独立文件 tab 之间共享打开标签、草稿、光标/撤销历史和磁盘冲突状态；不同 Side 的同绝对路径互相隔离。`Open in tab` 继承当前编辑状态。Filesystem 的编辑器标签条显示该 Side 的全部打开标签，不随浏览目录过滤；Session Files tab 保持现有目录过滤。标签列表与草稿沿用 `editor-persist`：标签存 `localStorage`、草稿存 `sessionStorage`（仅当前浏览器标签页），键为 `Side + 规范化路径`（含整机路径），随刷新恢复，但不进 Daemon、不写 Local history。
16. **整机 Filesystem 保留 `in_use` 保护。**重命名、删除或移动的目标如果本身就是或包含有记录的 TUI Session cwd、正在移除的 worktree，或打开 Shell Terminal 的起始 cwd，仍拒绝并返回明确原因。首版不提供强制删除；这与当前 Files tab 的保护范围一致。
17. **挂载点保护覆盖祖先目录。**除挂载点自身外，任何其子树包含挂载点的目录也不能被重命名、删除或移动；否则删除 `/mnt` 会递归破坏 `/mnt/data` 的挂载卷内容。挂载点内部的普通条目仍按正常规则操作。
18. **多 Side 的标签可区分。**主区 standalone 标签始终带 Side（`Filesystem · hub`、`Terminal · docker`）；编辑器标签平时只显示文件名，仅当不同 Side 的标签显示相同路径或文件名时加 Side 后缀，tooltip 与面包屑显示 Side。
19. **失去整机信任时保留上下文并 fail closed。**浏览器从 Host-local 变为 Remote，或该 Side 的 roots 缩小，而已打开的 Filesystem 标签停在越界路径时，保留该标签和路径，显示“无权访问/仅允许 roots”的状态与重试，已有草稿保持只读且禁止保存和写操作；不自动改写回 roots 顶层。恢复到 Host-local 或 roots 重新包含该路径后，重试可继续。在受限上下文中全新打开的标签仍从 roots 顶层开始。
20. **整机目录按需读取、列级报错。**左侧父级目录列表与右侧 Contents 按需读取（ADR-0033）；刷新按钮重读顶部与当前/父级目录，不为目录建立后台监听；单个目录读取失败（EACCES、已删除等）只在对应列显示错误行并可重试，另一列继续可用。
21. **首版不增加后退/前进历史。**导航由面包屑、HOME 快捷按钮、“上一级”和左侧父级列表点击承担；不增加独立历史栈，避免额外状态与快捷键冲突。

## 考虑过的选项

- **把 Side 的虚拟连接视为本机**：实现最省事，但任何远程浏览器都会获得整机读写，直接击穿现有 roots 边界。拒绝。
- **所有浏览器都只看 `--roots`，整机文件靠逐路径 grant**：每次访问系统目录都弹授权，也无法形成连贯的整机目录浏览。拒绝。
- **让远程浏览器也能查看整机**：缩小输入面后仍会暴露主机文件系统、HOME 凭证和任意文件写权限。拒绝。
- **把整机权限做成一个全局 `outsideGrants` 目录集合**：会把“当前浏览器是否可信”与“过去授权过哪些路径”混在一起，连接断开后仍残留权限。拒绝。
- **为 roots 外的整机编辑保存隐藏 Local history**：会在用户没有要求历史的位置复制凭证和敏感文件，也会让历史存储无界增长。拒绝，roots 内沿用现有 Local history，roots 外不写。
- **为 HOME Terminal 增加 tmux 持久化**：会把一个脱离 Session 的简单 shell 入口扩成第二套会话恢复系统，改变现有 Shell Terminal 生命周期；首版拒绝，保持 Daemon 内存生命周期。
- **切换 Side 时原地改写 standalone 页面**：会让用户在多台机器之间误把当前目录、编辑器或共享终端当成同一对象，也容易丢掉原 Side 的上下文。拒绝，改为打开或聚焦目标 Side 的已有标签。
- **允许两个 standalone pane 单独组成 split**：会打破当前 split、当前会话、dock 归属和关闭标签都围绕 Session 的不变量，而且需求并未要求无 Session 的双栏工作区。首版拒绝。
- **编辑器状态继续只按绝对路径标识**：Hub、Docker 和 SSH 上的同路径会互相覆盖草稿与冲突状态。拒绝，改为 `Side + 规范化路径`。
- **取得整机权限后移除 `in_use` 保护**：OS 权限允许写，不代表删除正在使用的工作目录或 worktree 是安全的；会破坏可恢复的 Session 和终端上下文。拒绝。
- **只保护挂载点目录本身**：删除其父目录仍可能递归清空挂载卷。拒绝，保护所有包含挂载点的祖先。
- **首版兼容原生 Windows Side**：盘符、UNC 与 POSIX 路径语义不同，还要处理 Windows 特殊文件与 ACL；会把 POSIX 信任模型扩成未验证的第二套权限体系。首版禁用入口。拒绝。
- **HOME Terminal 列出该 Side 上所有 cwd 为 HOME 的 Shell Terminal**：Session 的 cwd 恰好是 HOME 时，两边会互相看到并关闭对方的 shell，违背“脱离会话本身”。拒绝，改为 `home` 归属分组。
- **Filesystem 的编辑器标签条按当前浏览目录过滤**：在整机目录里切换目录会隐藏已打开的编辑器，也违背同一 Side 共享编辑状态。拒绝，改为显示该 Side 全部打开标签。
- **失去整机信任时静默改回 roots 顶层或丢弃草稿**：会无声丢失用户上下文和未保存编辑。拒绝，保留路径与只读草稿，等待恢复后重试。
- **递归搜索跨嵌套挂载点、跨文件系统移动自动退化为复制 + 删除**：前者会误扫网络/容器挂载，后者不是原子操作且失败时会留下半完成状态。拒绝。

## 后果

- 新增任一 Side 文件或终端请求时，都必须同时检查真实浏览器信任标记和目标路径范围；不能仅凭 Side 本地的 `sameBrowser` 判断。
- Host-local browser 可以方便地管理多台机器的文件，但拥有 daemon 进程同等的文件系统破坏力；Remote browser 的边界保持 fail closed。
- Filesystem tab 页内编辑与独立文件 tab 的权限不同：同一路径在页内可写，在 roots 外 Open in tab 仍只读；UI 必须清楚显示只读状态。
- 需要覆盖伪造信任标记、远程浏览器访问 `/` 与 HOME Terminal、跨 Side 访问及 roots 外信息泄漏的测试。
- 必须覆盖挂载点本身保护、`/proc`/`/sys`/`/dev` 只读与搜索排除、特殊条目拒绝打开、符号链接目标越界/循环，以及 `/` 禁用递归搜索和批量 Replace 的测试。
- 必须覆盖 roots 外编辑不写 Local history、同一 Side 多浏览器附着同一 HOME Shell Terminal、页面关闭只 detach、显式关闭结束 shell、Daemon 重启结束 shell，以及 Side 不可用/配置移除/切换后标签与 shell 保持不变的测试。
- 必须覆盖 standalone 只能与 Session 组成 split、不同 Side 同路径编辑状态隔离、`in_use` 拒绝包含祖先路径，以及删除/移动包含挂载点的祖先目录被拒绝的测试。
- 必须覆盖 HOME Terminal 与 Session 终端面板在同 cwd=HOME 时不互相列示、Filesystem 显示该 Side 全部打开标签、整机草稿只存浏览器本地、失去整机信任时路径与只读草稿保留、Remote 的 Roots 列表/面包屑边界/越界符号链接、搜索不跨嵌套挂载点、跨文件系统移动拒绝、列级错误与多 Side 标签区分。
- Host-local 与 Remote 的判定属于安全边界，后续若要改成本机会话 token 或设备认证，必须重新审视本 ADR。
- Shell Terminal 是 daemon 运行用户权限下的 PTY，不受 roots 沙箱限制（与现有 Session 终端一致）；Remote browser 的 HOME Terminal 可用性仍由已定的 HOME-in-roots 规则控制，本 ADR 不引入终端沙箱。

## 证据

- 2026-12-23 盘问确认：Filesystem/HOME Terminal 的入口与机器范围、Host-local 整机访问、Remote roots-only 降级、整机 OS 权限写入、页内编辑器与独立文件 tab 的权限差异、Linux/POSIX 平台范围、HOME 解析、特殊条目与危险路径护栏、搜索范围及破坏性确认边界；Local history 的 roots 边界、HOME Terminal 的跨浏览器共享与内存生命周期、Side 的不可用/切换/移除语义、批量 Replace 的目录范围、split 的 Session 锚点、按 Side + 路径隔离的编辑器状态、`in_use` 保护和挂载点祖先保护；以及 HOME 终端归属分组、Filesystem 全标签视图与多 Side 标签、整机草稿持久化、信任降级保留上下文、Remote roots 呈现与越界符号链接、搜索不跨挂载点、跨文件系统移动拒绝、按需读取/列级报错和首版无后退/前进历史。目录界面由 ADR-0033 改为左右两级列表。
- `packages/daemon/src/server.ts`：`sameMachine()` 只根据真实 HTTP 请求的 host 与 socket remoteAddress 判定本机；Side 虚拟连接的 `req === undefined`，因此 Side 自身无法据此证明浏览器在本机。
- `packages/daemon/src/outside-grants.ts`：现有 roots 外 grant 只允许单文件只读，且只对本机浏览器生效。
- `packages/daemon/src/sides.ts`：转发目标可按显式 `side` 选择；未携带 `side` 的路径请求会按路径归属猜测，不能用于 `/`。
- `packages/daemon/src/terminals.ts`：Shell Terminal 由 `node-pty` 直接创建并保存在 Daemon 内存；`list(cwd)` 列出同一 cwd 的开放终端，Daemon 重启即丢失，没有 tmux 持久化。
- `packages/daemon/src/local-history.ts`：`known()` 只接受 `opts.allowed(path)` 为真的路径，说明现有 Local history 本来就是 roots 内能力。
- `packages/web/src/split.ts`：`valid()` 与 `splitTo()` 强制每个 split 至少含一个 Session；standalone 文件 tab 只能与 Session 配对。
- `packages/web/src/editor-store.ts` 与 `pane-ref.ts`：现有编辑器 store 只按路径索引，文件 ref 的 identity 也只取路径；扩展到多 Side 时必须改为 Side + 规范化路径，否则同名绝对路径会冲突。
- `packages/daemon/src/fs-ops.ts` 与 `server.ts`：`busy()` 当前覆盖有记录的 TUI Session cwd、正在移除的 worktree 和打开的 Shell Terminal 起始 cwd；`resolve()` 不解析最后一段，因此对符号链接条目的重命名/删除作用于链接本身。
- `packages/daemon/src/terminals.ts`：`list(cwd)` 只按起始 cwd 过滤且跨连接共享，没有入口归属字段；HOME Terminal 需要新增 `home` 归属，否则 Session cwd 为 HOME 时会串台。
- `packages/web/src/editor-persist.ts`：标签列表存 `localStorage`、草稿存 `sessionStorage`，当前只按路径标识；扩展到多 Side 必须改为 `Side + 规范化路径`。
- `packages/daemon/src/area-files.ts` 与 `grep.ts`：现有文件树按需展开、有刷新按钮和节点级错误行，`fs.watch` 只用于已打开文件的 stat 轮询；find-in-files 走有界 `git grep`，不跨嵌套挂载点需要显式裁剪路径。
- `packages/daemon/src/fs-ops.ts`：`renameSync` 跨文件系统返回 EXDEV，首版将其转为明确拒绝而不是复制 + 删除。
