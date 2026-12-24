# ADR-0028：Web UI 用 Svelte 5 替代 React

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0016）

Web UI 是 `packages/web-svelte`（Svelte 5 + Vite + Tailwind），是唯一的 Web 应用；React 应用已删除（留在 git 历史里）。`packages/web` 保留 Svelte 应用 import 的纯逻辑（i18n、layout/tabs、theme、shortcuts、public 资产等），自己没有构建。选 Svelte 的原因：同样的负载下主线程和 long-task 时间显著更低、重载更快。
