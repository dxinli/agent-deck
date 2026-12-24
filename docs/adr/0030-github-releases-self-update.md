# ADR-0030：自更新走 GitHub Releases

- 状态：accepted（2026-12-24）

## 背景

`agent-deck` 不发布 npm 包（ADR-0017），但原有自更新仍查询 npm registry 的 `agent-deck/latest`，结果实际上永远查不到更新；`agent-deck update` 也没有连接到任何可发布的渠道。发布物本身已经是 `npm pack` 产物，放进 GitHub Releases 即可作为可校验的下载源，而不需要把包发布到 npm。

## 决定

**更新源：GitHub Releases。** 默认清单 URL 为 `https://github.com/dxinli/agent-deck/releases/latest/download/latest.json`。`AGENT_DECK_UPDATE_URL` 可覆盖清单 URL（https 任意主机，plain http 只允许 loopback：`127.0.0.1`、`localhost`、`[::1]`；用于测试与镜像）。移除 `AGENT_DECK_UPDATE_REGISTRY` 和 npm registry 检查。

**清单与校验。** 清单是 JSON `{ version, tarball, sha256, node? }`：`version` 必须是 `X.Y.Z`；`tarball` 是相对清单 URL 或绝对 URL（https；loopback 允许 http）；`sha256` 是 64 位十六进制；`node` 可选，非空字符串。发布资产为 `agent-deck-<version>.tgz`（`npm pack` 产物）与 `latest.json`。清单里的 tarball URL 固定指向发布 tag（`https://github.com/<owner>/<repo>/releases/download/<tag>/agent-deck-<version>.tgz`），不使用会随新版本移动的 `/latest/`。

**安装：versions 目录 + 单一 Launcher。** `installVersion` 下载 tarball、校验 SHA-256、把它写到临时目录，运行：

```text
npm install --prefix <configDir>/versions/<version>.partial --omit=dev --no-save --no-fund --no-audit <tarball>
```

不传 `--registry`，由 npm 按用户配置解析依赖（包括原生模块 `node-pty`）；Side bundle 下载 `node-pty` 仍走 npm registry，与 agent-deck 自身更新无关。确认 `package.json` 的版本等于目标版本且 `dist/cli.js` 存在后，原子 rename 到 `<configDir>/versions/<version>`；失败时清理 `.partial` 与临时文件，失败前后都不留下可用版本。`installedVersions()` 只认有 `dist/cli.js` 且没有 `failed-start` 标记的版本目录；`pruneVersions()` 保留当前版本与上一个版本（更新的版本、`.partial` 和其它名字不动）。全局只安装一个 `agent-deck`（`dist/launcher.js`），它启动自己的包或 `versions/` 里更新的最新版本；更新不覆盖全局安装、不需要 sudo、不需要重新全局安装；`npm list -g` 可能仍显示旧版本（已接受）。Launcher 在已安装版本 10 秒内以非 0、非 2（用法错误）、非 75、非信号退出码退出时写 `failed-start` 标记并回退到上一个版本。

**手动更新、每日检查与 UI 提示。** 保留已有的每日检查和 UI 更新提示（`update_available` / `update_state`）：检查到新版本只提示，不静默自动安装。`agent-deck update` 是 Client command：有运行中的 Hub 时发 `update.install` + `update.restart`，没有 Daemon 时直接安装到 `versions/`，下次启动生效；UI 的 Update 按钮与 Settings › About 的检查走同一套消息。`--now` 允许立即重启。

**空闲 / `--now` 重启。** Launcher 管理的 Daemon 在 `update.restart` 后不需要外部的 `stop`：没有活跃会话和打开终端时立刻进入 `restarting` 并以 `75` 退出，由 Launcher 用新版本拉起；有活跃会话时显示 `waiting`，等所有活跃回合空闲并再过 5 秒（`RESTART_GRACE_MS`）才退出；只有打开的终端时等它们关闭。`update.restart { now: true }`（`agent-deck update --now`）立即结束等待并退出。`agent-deck update` 在空闲或 `--now` 路径下等旧 pid 退出、新 `daemon.json` 的 pid 通过 `/auth`，并校验版本等于刚安装的版本；若 Launcher 因新版本启动失败回滚，返回非 0。

**systemd / 非 Launcher / dev / attach-started。** systemd 管理（`managedBy: "systemd"`）时更新器只安装，`update.restart` 返回手动提示 `systemctl --user restart agent-deck.service`，不退出；直接启动且非 Launcher 的 Daemon 同样只安装并提示手动 `agent-deck stop && agent-deck start`。源码 checkout（`version === "dev"`）没有更新器，`agent-deck update` 拒绝并提示 `git pull`。attach-started Hub 的更新是 retire：不安装到自己的 versions，等没有运行中的回合后以 0 退出，下一次 attach 启动附着 Hub 的当前构建。`--no-update-check` 关闭更新器（`update_unavailable`）；此时 `agent-deck update` 仍会安装到 versions，并提示手动重启。

**发布工作流。** `.github/workflows/release.yml` 由 `v*` tag 触发：校验 tag 等于 `packages/agent-deck/package.json` 的 version；`npm ci`、`npm run typecheck`、`npm test`、`npm run build -w agent-deck`；`npm pack` 生成 tarball；`scripts/release-manifest.mjs` 生成 `latest.json`（含 SHA-256、tag 固定的 tarball URL、可选 `node`），并独立校验；最后 `gh release create --generate-notes --latest --verify-tag` 创建非 prerelease 的 GitHub Release。

**与 ADR-0017 的关系。** ADR-0017 的“不发布 npm 包”继续有效：仍不向 npm registry 发布 `agent-deck`。其中“自更新仍查 npm `agent-deck`”一句被本 ADR 取代：自更新改为读 GitHub Releases 的 `latest.json` 并安装 release tarball。ADR-0017 里“安装走源码构建 + `scripts/release-local.mjs`”对源码安装仍然成立；发布版用户通过 GitHub Releases 更新。

## 取舍

- **GitHub Releases 而不是 npm registry**：与“不发布 npm 包”一致，发布资产可固定到 tag、可校验；代价是更新时需要能访问 GitHub Releases（可用 `AGENT_DECK_UPDATE_URL` 指向镜像）。
- **清单 SHA-256 而不是只靠 TLS**：下载后能检测 tarball 被替换或损坏；清单本身仍依赖 GitHub 的 HTTPS 信任，未做独立签名（后续可加签名而不改安装布局）。
- **versions 目录 + 单一 Launcher 而不是原地覆盖全局包**：无需 sudo、安装原子、天然保留上一版回滚、失败标记可跳过坏版本；代价是磁盘上会留当前与上一版，`npm list -g` 可能与实际运行版本不同。
- **用本地 `npm install` 安装 tarball 而不是随包分发所有原生二进制**：复用用户的 npm 配置并让 `node-pty` 匹配本机 Node/平台；代价是 `agent-deck update` 需要 npm 可用（Side bundle 另有自己的离线路径）。
- **空闲后等 5 秒再重启，`--now` 可立即**：避免打断正在运行的回合，又不强迫用户一直等；代价是重启时机带有延迟和“回合刚结束又被占用”的重新计时。
- **systemd / 非 Launcher 只安装并提示手动重启**：不绕过服务管理者的生命周期，也不让没有父进程的 Daemon 退出后没人拉起；代价是这些模式不能一条命令完成重启。
- **每日检查 + UI 提示，不静默自动安装**：用户决定何时安装与重启；代价是新版本不会自动生效。
- **attach-started Hub 用 retire 而不是自安装**：它的构建由附着 Hub 提供，单独更新会与附着 Hub 的构建不一致；代价是远端 Side 更新由 Hub 驱动（`side.updateRemote`），Side 不会自己轮询。

## 后果

- `update.ts` 的 registry 检查替换为 manifest 获取、解析、SHA-256 校验与本地 tarball 安装；删除 `AGENT_DECK_UPDATE_REGISTRY`，新增 `AGENT_DECK_UPDATE_URL`。
- `UpdateState` 增加 `manual`（带 `command`），`UpdateRestartResult` 增加可选 `manual`；`update.install` 的客户端请求超时提高到 10 分钟。
- `versions/` 与 Launcher 的回退/剪枝兼容既有布局；新增 `scripts/release-manifest.mjs` 与发布工作流。
- Side 更新仍由 Hub 的 `side.updateRemote` 驱动（Hub 把当前构建装到 Side 并在那里跑 `agent-deck update`；attach-started Hub 退休后由 Hub 重新拉起自己的构建）；本机 `agent-deck update` 不管理远端 Side。
