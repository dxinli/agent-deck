# Terminal-first fork

> 状态：draft · 2026-12-16 · 硬分叉基线：upstream `main` @ `8687905`（不再跟踪上游）

本目录是本 fork 的权威文档。上游的 SDK 会话、OpenCode Engine、composer/timeline 等已在 [ADR-0011](adr/0011-tui-only-remove-sdk.md) 中删除：**TUI Session 是本 fork 唯一的 Session 形态**；没有 Session kind、handoff 或 SDK 兼容模式。

## 为什么做这个 fork

`/ship` 和 `/steward` 是 Claude Code **TUI 内置命令**。SDK 会话的 `system/init` 与 slash command 列表看不到它们，也无法触发 TUI 的补全、确认和权限弹窗。要保留这些能力，会话区必须运行真实的 TUI。

目标不是把 TUI 解析成聊天，而是：

- **会话区**：PTY + tmux 上的真实 `claude`，用终端渲染。
- **语义**：Transcript（只读，自写本地读取层）+ Hooks（尽力而为）作为旁路。
- **其余 UI**：沿用上游的壳（files / git / worktree / settings / addons / 通知等），删掉 SDK 会话相关入口与设置；UI 布局基本不变。
- **单一会话形态**：只保留 TUI，删除上游 SDK/OpenCode 会话路径（ADR-0011）。

## 与上游的关系

- **正式硬分叉**（ADR-0011，取代 ADR-0004/0006/0010）：以 `8687905` 为起点独立演进，不再承诺 `main == upstream` 或每月 rebase；上游改动按需参考或 cherry-pick。
- 根 `CONTEXT.md` 已按 fork 口径更新；本目录文档是 fork 的权威描述。
- 上游 `docs/spec.md`、`docs/site/`、`docs/adr/` 保持原样，只作为上游参考。其中 SDK 会话、OpenCode Engine、composer/timeline、orchestration 等章节已不适用于本 fork；与 fork 不一致处，以本目录与 `CONTEXT.md` 为准。
- 上游 ADR 0018（one owning driver）与 0017（session tab action ownership）随两 kind/handoff 一起失效。

## 阅读顺序

| 顺序 | 文档 | 回答 |
|---|---|---|
| 1 | [CONSTRAINTS.md](CONSTRAINTS.md) | 什么必须始终成立 |
| 2 | [REQUIREMENTS.md](REQUIREMENTS.md) | 要什么、怎么验收 |
| 3 | [DESIGN.md](DESIGN.md) | 如何实现 |
| 4 | [SESSION-KINDS.md](SESSION-KINDS.md) | 单一 Session 形态、SDK 删除范围与旧数据迁移 |
| 5 | [ACCEPTANCE.md](ACCEPTANCE.md) | 手工/自动验收 |
| 6 | [GLOSSARY.md](GLOSSARY.md) | 术语（与上游不一致处以本文件为准） |
| 7 | [OPS.md](OPS.md) | 部署、systemd、升级、日志、故障排查 |
| 8 | [adr/](adr/) | 关键取舍；[ADR-0011](adr/0011-tui-only-remove-sdk.md) 记录删除 SDK 与硬分叉 |

## 文档规则

- 约束（C）是不可变量；违反即 bug。需求（R/Q）可分期、可协商。ADR 记录为什么这样选。
- 每条 R 必须有对应的 A；每条 C 必须有验证方式；每条 ADR 必须有备选与后果。
- 不把实现写进需求，不把需求写进设计；取舍理由只放 ADR。
- “上游”指 `cuonghuunguyen/claude-code-ui`，仅作为历史基线与参考；本 fork 不再要求 `main` 等于上游。

## 非目标

- 不抓屏、不解析 ANSI 生成聊天消息。
- 不恢复 SDK 会话、OpenCode Engine、composer/聊天时间线、orchestration 等已删除能力（ADR-0011）。
- 不做云托管、多用户、其他 CLI。
- MVP 不覆盖 Windows 原生；WSL/Linux 优先。

## 文档状态

| 文档 | 状态 | 下一步 |
|---|---|---|
| CONSTRAINTS | draft | 评审后 accepted |
| REQUIREMENTS | draft | 评审后 accepted |
| DESIGN | draft | 随 SDK 删除实现更新协议/迁移细节 |
| SESSION-KINDS | draft | 替换原两列表/handoff 计划，作为删除与迁移施工清单 |
| ACCEPTANCE | draft | 补 A8（SDK 删除与迁移）实测记录 |
| GLOSSARY | draft | 随实现补充术语 |
| ADR-0011 | draft | 评审后 accepted；取代 0004/0006/0010 |