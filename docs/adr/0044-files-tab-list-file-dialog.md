# ADR-0044：Files tab 只保留文件列表，文件在 File dialog 中渲染

- 状态：accepted（2026-12-31）；已实现
- 关联：修订 [ADR-0041](0041-session-only-main-area.md) 第 5 条（Session 文件在 Files tab 编辑）与 [ADR-0043](0043-merge-side-panes-and-project-databases.md) 的 Files tab 描述；[CONTEXT.md](../../CONTEXT.md)

## 背景

Files tab 在侧栏里同时渲染文件树和编辑器标签：480px 宽的面板既放树又放 CodeMirror 和 markdown 预览，窄屏还要在 beside 树和 drawer 之间切换并维护 resizer、scrim、编辑器 remount 逻辑。点击文件后内容被塞进狭窄的侧栏；用户希望列表只负责浏览，文件的阅读与编辑放到更大的弹窗里。

## 决定

1. **Files tab 只显示文件列表。** 保留文件树（过滤、git 标记、上下文菜单、重命名 / 删除等操作）与当前文件的 Timeline；顶部不再显示 `Files` 标题 / 折叠开关，改为一行过滤框加收起、定位、刷新三个图标按钮。删除内嵌编辑器标签、FileEditor、beside / drawer 布局、scrim 和树宽拖动条。
2. **点击文件打开 File dialog（Pop out 弹窗）。** 单击树里的文件按 preview 打开（替换上一个 preview 标签），双击 / 上下文 Open 固定标签；Quick Open、find in files、文件链接、Read 卡片、Git pane 的已改动文件和 viewer 弹窗的打开操作统一走 File dialog，并在需要时在 Files 树的列表里 reveal 该文件。
3. **File dialog 只负责渲染。** 弹窗使用共享 editor store 的编辑器标签和当前文件的 FileEditor（源码 / 预览 / 分屏、Save、Annotate、媒体、通知、Add to chat）；不再显示文件树，删除侧栏的 Pop out 按钮和弹窗里的 Open in editor 按钮。关闭弹窗后焦点回到打开它的元素，标签、草稿、光标与撤销历史留存在共享 store 中。
4. **文件树菜单去掉重复项。** 不再保留单独的 Open in file dialog 菜单项（Open 已经打开弹窗）。

## 被拒绝的方案

- **保留 Files tab 内嵌编辑器，只压缩样式**：没有解决窄栏同时承载树和编辑器的拥挤，仍保留 beside / drawer 两套布局。
- **File dialog 保留文件树**：侧栏已经有列表，弹窗再挂一份树重复入口并增加布局和焦点复杂度。
- **把文件放进 Main area 标签**：与 [ADR-0041](0041-session-only-main-area.md) 的“Main area 只放 Session”冲突。

## 后果

- `FilesPanel` 简化为文件列表，移除 `showTree` / `onToggleTree` 与 `filetree.toggle` 命令和快捷键（文件树始终显示）；新增文件弹窗专用的编辑器面板（标签条 + FileEditor），`FileDialog` 不再渲染树。
- 共享 editor store、EditorSyncHost、草稿持久化与 Filesystem Tool view 的 FileEditor 不变；文件编辑、预览和草稿能力不丢失。
- 取舍：不能一边看文件树一边看文件内容；切换文件需要关闭弹窗后再从 Files 列表点击，或使用弹窗里已有的标签和 Quick Open / 文件链接。
