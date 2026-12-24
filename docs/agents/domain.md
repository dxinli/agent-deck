# Domain 文档

工程类 skill 探索代码前，按下面的顺序读领域文档。

## 先读

- 根 `CONTEXT.md`（唯一术语表），或
- 根 `CONTEXT-MAP.md`（如果它存在）：它指向每个 context 各自的 `CONTEXT.md`，读和当前主题相关的那几个
- `docs/adr/`：读和你要改的地方相关的 ADR。多 context 仓库里还要看 `src/<context>/docs/adr/`

这些文件不存在时**静默继续**：不要提醒、不要主张创建它们。术语或决策真正定下来时，再由 `/domain-modeling` skill（经 `/grill-with-docs`）按需创建。

## 用术语表里的词

写 issue 标题、重构提案、假设、测试名时，用 `CONTEXT.md` 里定义的词，不要用它 `_Avoid_` 里列的同义词。需要某个概念但术语表里没有：要么是你自造了项目不用的词（再想想），要么真有缺口（记下来给 `/domain-modeling`）。

## 和 ADR 冲突就明说

如果输出和已有 ADR 矛盾，显式标出来，不要默默覆盖：

> 与 ADR-0007（…）矛盾，但值得重开，因为……
