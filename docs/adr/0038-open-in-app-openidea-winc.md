# ADR-0038：Open in app 增加 OpenIDEA 与 Winc

- 状态：accepted（2026-12-29）
- 关联：修订 [ADR-0031](0031-open-in-app-ssh-sides.md)（SSH Side 的远程编辑器）与 [ADR-0032](0032-open-in-app-browser-side.md)（Remote browser 可用的编辑器）

## 背景

OpenIDEA 与 Winc 都是支持 SSH 远程开发的桌面编辑器，需要与 VS Code 一样出现在 Open in app 入口中。两者的远程打开方式不同：

- OpenIDEA：CLI `openidea`，本地打开与 VS Code 相同；远程用 `openidea ssh://<host>/<folder>`，浏览器 URI 为 `openidea://open?ssh=<host>&project=<folder>`；远程只接受项目文件夹。
- Winc：CLI `winc`，本地打开与 VS Code 相同；远程用 `winc ssh://[user@]host[:port]/<path>[:line]`；`winc://` 只接受本地文件，没有远程 URI。

## 决定

- **探测与本地打开**：Daemon 探测 `openidea` / `winc`（macOS 无 CLI 时回退到应用包内的 CLI：`OpenIDEA.app/Contents/Resources/bin/openidea`、`winc.app/Contents/MacOS/winc`）。本机与 WSL Side 用与 VS Code 相同的目标（文件夹自身，文件带项目根）。
- **SSH Side（Host-local browser）**：Hub 机器探测到的 VS Code、Cursor、OpenIDEA、Winc 都可用。OpenIDEA 打开 `ssh://<alias>/<folder>`，文件打开所属项目根；Winc 打开 `ssh://<alias>/<root>` 与 `ssh://<alias>/<file>`（文件位于项目根下，按文件打开）。别名仍是 Side id `ssh:<alias>` 里的 ssh config Host。
- **Remote browser**：只显示有远程 URI 的 VS Code、Cursor、OpenIDEA；OpenIDEA 用 `openidea://open?ssh=<alias>&project=<folder>`。Winc 不出现在 Remote browser 菜单，因为它的 URI scheme 不能打开远程目录。Remote browser 仍不能在 Hub/Side 机器启动应用（ADR-0032 门禁不变）。
- **服务端校验**：`isRemoteEditor` 接受 `code` / `cursor` / `openidea` / `winc`；Remote browser 的 URI 能力单独由 `isRemoteUriEditor`（`code` / `cursor` / `openidea`）约束。

## 取舍

- Winc 在 Remote browser 不可用：换取不展示一个点了会失败的入口；它在 Host-local browser 的本机、WSL Side 与 SSH Side 都可用。
- OpenIDEA 的远程文件打开项目根而不是定位到文件：与 OpenIDEA 的远程项目模型一致，和 ADR-0032 对 remote URI 的处理相同。
- 新增编辑器仍然只在 Hub 机器上启动（Host-local），不改变 ADR-0032 的信任边界。

## 后果

- `EditorId` 增加 `openidea`、`winc`；`RemoteEditorId` 增加两者；新增 `RemoteUriEditorId` / `isRemoteUriEditor`。
- `open-external.ts` 的 `EDITORS`、`remoteCommand` 与前端 `REMOTE_EDITORS`、`remoteEditorUri`、Remote browser 门禁同步更新。
- 文档与测试覆盖本地探测、SSH Side 命令与 Remote browser URI。
