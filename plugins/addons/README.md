# addons 插件

`write-addon` skill：让 Claude 用带类型的 addon SDK（`packages/addon-sdk`）写一个 agent-deck addon。参考：`docs/architecture/addons.md`。

```
claude plugin marketplace add dxinli/agent-deck
claude plugin install addons@agent-deck
```

从本地检出开发：`claude --plugin-dir plugins/addons`。校验：`claude plugin validate --strict plugins/addons`。
