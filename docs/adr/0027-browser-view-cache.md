# ADR-0027：浏览器只保留 View cache，不是事实来源

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0014）

浏览器在 IndexedDB（`agent-deck-cache`）里缓存最近一次的会话列表与只读视图，只为了页面加载时先画出来（socket 还没连上时）。它永远是缓存：Daemon 身份（`daemon-id`）或 token 变化时丢弃；当前 Svelte 应用只保存会话列表。
