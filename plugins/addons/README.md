# addons plugin

The `write-addon` skill: Claude writes a [agent-deck](https://github.com/dxinli/agent-deck) addon with the typed addon SDK (`packages/addon-sdk`). Guide: `docs/site/features/addons.md`.

```
claude plugin marketplace add dxinli/agent-deck
claude plugin install addons@agent-deck
```

Development from a checkout: `claude --plugin-dir plugins/addons`. Validate: `claude plugin validate --strict plugins/addons`.
