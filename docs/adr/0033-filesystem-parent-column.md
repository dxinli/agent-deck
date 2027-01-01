# ADR-0033：Filesystem tab 由父级路径承载层级，左侧显示上一级目录列表

- 状态：accepted（2026-12-26）
- 修订（2027-01-01）：Contents 行右侧只显示文件大小与挂载点 / 只读 / 受保护 / 越界 / 循环 / 特殊徽标，修改时间放在行悬浮提示里（`YYYY-MM-DD HH:mm`，24 小时制）；文件操作（Duplicate、Copy、Cut、Copy to、Move、Rename、Delete）与 Open in app 一起收在右键菜单里，不在行内常显按钮（`machine.list` 条目增加 `size` / `mtime`）
- 修订（2027-01-01）：顶部移除范围徽标（不再显示 “Whole machine / Allowed folders”），所有访问策略下 Filesystem 顶部栏与面包屑外观保持一致
- 关联：修订 [ADR-0015](0015-whole-machine-filesystem-trust.md) 第 4、20、21 条的目录树界面；更新 [sides.md](../architecture/sides.md) 的 Filesystem tab 说明

## 背景

整机 Filesystem tab 之前采用递归目录树：左侧从 `/` 起步按需展开，右侧 Contents 显示当前目录。树层级与顶部面包屑重复，深层路径要逐级展开，左侧筛选只覆盖已加载的树节点（折叠上级后命中项不可见），也保留了与当前浏览无关的展开状态持久化。

目标界面是“树结构由上面的路径承载，左侧显示右侧列表的上一级列表”：

- 路径为 `/home/me/code` 时，右侧 Contents 是 `/home/me/code` 的目录列表，左侧是 `/home/me` 的目录列表（含 `code` 行，高亮并滚动到可见处）。
- 层级切换由面包屑、HOME 快捷按钮和 Up 承担，左侧只列一级父目录内容。

## 决定

1. **层级由面包屑承载，右侧当前目录、左侧父级目录。** 左侧通过 `parentLocation` 列当前 `loc` 的上一级目录：整机 `/` 的顶部没有上一级列表；Remote 单个 root 的顶部左侧显示合成的 root 行（外观与 Host-local 父级列表一致，不读取根外目录）；Remote 多 root 在 Roots 列表（`loc === null`）时左侧为空，进入某个 root 后左侧列 Roots 列表并高亮当前 root。面包屑在所有视图都按完整路径分段显示（`home / sakura / ...`），Remote root 以上的祖先段只展示、不可点击。右侧 Contents 仍是当前目录的完整列表，左侧高亮并 `scrollIntoView` 当前目录所在行。窄屏（`< md`）隐藏左侧父级列与父级筛选，只显示右侧 Contents/编辑器；目录操作栏保留在右侧列表上方，层级切换依靠面包屑、HOME 与 Up。
2. **移除递归目录树、展开状态与树节点懒加载。** 不再维护 `expanded` 集合、`agent-deck.filesystem.expanded.<side>` 持久化、节点级 `machine.list` 懒加载和 `treeAncestors`；父级列表与右侧目录一样按需 `machine.list` 读取，顶部边界复用 `machine.list(null)` 的结果。
3. **左侧列表交互与筛选。** 目录点击导航（右侧切换目录、左侧切到其父级），文件/可跟随链接点击打开，特殊/越界/循环链接禁用；外部应用右键菜单保留。左侧顶部的筛选框只筛选当前父级列表的条目名称（无命中时显示 no-match）。不显示挂载点、只读、受保护徽标；符号链接目标仍在悬浮提示里，不另起行。
4. **左右列独立加载与报错。** 左侧父级列表与右侧 Contents 各自有 loading/error 状态与 Retry，互不隐藏；错误保留在对应列。

## 取舍

- 放弃递归树一次看到整棵路径的便利，换取左侧始终只显示与当前目录同级的一层，避免树与 Contents 重复、深层展开和筛选折叠命中不可见。
- 每次进入新的父级目录需要发一次 `machine.list`（同父级的兄弟目录切换可复用），顶部 `topPath` 与多 root Roots 列表复用已加载的 `topEntries`。
- 旧的 `agent-deck.filesystem.expanded.*` localStorage 键不再读取，不做迁移（保留在浏览器里不影响功能）。

## 后果

- `machine-fs-panel` 增加父级列表的加载/错误状态与 `loadParent`，删除 `expanded`/`refreshKey`/自动展开 effect；`machine-fs-tree.svelte` 与 `machine-fs-tree-node.svelte` 被 `machine-fs-parent-list.svelte` 与 `machine-fs-parent-row.svelte` 替代。
- `machine-fs-model.ts` 删除 `treeAncestors`、`loadExpanded`、`saveExpanded`、`MAX_EXPANDED`、`expandedStorageKey`；保留 `parentLocation` 作为唯一父级计算。
- 同时修复窄屏 pane 判定：session 自己打开的 `file:<session uuid>:<path>` tab 与 standalone 页面（`file:@<side>:<path>`、`filesystem:*`、`home-terminal:*`）都按 `session` pane 显示，不因 `file` kind 被当成 dock pane 而隐藏主区域。
- `docs/architecture/sides.md` 的 Host-local Filesystem tab 说明同步为左右两级列表与父级筛选/高亮行为；ADR-0015 第 4、20、21 条的目录树表述以本 ADR 为准。
