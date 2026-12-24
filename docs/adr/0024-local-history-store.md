# ADR-0024：Local history 是 config 目录里自己的存储

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0010）

Local history（文件被覆盖前的内容快照）放在 `<configDir>/history/`，不用 git、也不依赖项目仓库：Files 里保存、agent 的 Edit/Write、rollback 之前都会留一份（每文件最多 50 条、每条 ≤256 KiB）。整机 Filesystem tab 在允许根之外的编辑不产生快照。
