# @agent-deck/e2e

脚本化验收测试：Cucumber `.feature` 文件由 [playwright-bdd](https://vitalets.github.io/playwright-bdd/) 编译、Playwright 跑在**真实 daemon + 真实 Claude Code CLI** 上（不进 CI）。

套件只放 `docs/testing.md` 里的关键旅程，别的不要放进来。

## 一次性准备

```sh
npm ci
npx playwright install chromium     # 每台机器一次（仓库根目录或 packages/e2e 里都行）
```

## 运行

```sh
npm run e2e                                    # 全部 feature
npm run e2e -- reconnect.feature               # 单个 feature（路径正则）
npm run e2e -- reconnect.feature -g "phone"    # 单个 scenario
npm run e2e:steps                              # 列出步骤（bddgen export）
```

`--` 之后的内容都传给 `playwright test`。环境变量：

| 变量 | 作用 |
|---|---|
| `E2E_SCRATCH` | 运行目录放哪（默认 `<tmp>/agent-deck-e2e`） |
| `E2E_EVIDENCE_DIR` | `Then I capture` 截图的目录（默认 `<run>/evidence`） |
| `E2E_PORT` | daemon 端口（默认用空闲端口；永不用 4280 或你自己 daemon 的端口） |
| `E2E_SKIP_BUILD=1` | 跳过开头的 `packages/web-svelte` 构建 |
| `E2E_APT_MIRROR` | 临时 SSH Side 容器里 apt 使用的 Debian 镜像（可选；不设时用镜像默认的 Debian 源） |
| `E2E_SIDE_NODE` | 把哪个 Node.js 以只读方式挂载到容器 `/opt/side-node`，让 `side.check` 跳过下载 Node.js（`1` 用 runner 自己的 Node.js，或填路径；不设时 bundle 安装自己的 Node.js） |
| `E2E_KEEP=1` | 通过后也保留运行目录 |

## 一次运行做什么

- 构建 web 应用，然后起**它自己的 daemon**：空闲端口、`XDG_CONFIG_HOME=<run>/ui-config`、清掉 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`（只用订阅登录）、清掉继承来的 `AGENT_DECK_*`。
- 每个 scenario 有独立的 scratch Project（`<run>/projects/<scenario>-r<retry>`），其中 `.claude/settings.json` 把 `permissions.defaultMode` 设为 `default`。
- 运行目录如果出现在你真实的 agent-deck config 里，或 daemon 没把 `daemon.json` 写进 `<run>/ui-config`，守卫会直接失败。
- Claude Code 会把 scratch Project 的 transcript 留在 `~/.claude/projects/<encoded path>`（登录也在那里）；运行不会删它。
- 单 worker、最多重试一次、scenario 240 秒、每个回合 120 秒。断言只针对结构（回复出现、卡片出现、回合结束），不针对回复文本。

## 加一个 step

1. `npm run e2e:steps`：能复用的就复用。
2. 否则加进对应的 `steps/*.steps.ts`；共享的定位器和流程在 `support/ui.ts`、`support/flow.ts`。step 用词保持少，写成“用户做了什么 / 看到了什么”。
3. 纯辅助函数（端口、kill 命令、路径）放 `support/`，不 import Playwright，并在 `test/` 里配 vitest 测试（`npm test` 会跑）。
4. 每个 scenario 以 `Then I capture "<name>"` 结尾。

## 调试循环

用 `playwright-cli` 驱动一个暂停的运行。后台跑；runner 会把自己的 pid 写进 `<run>/runner.pid`；运行目录路径在 `debug.log` 开头（`e2e run folder: <path>`）。

```sh
npm run e2e -- reconnect.feature -g "phone" --debug=cli > debug.log 2>&1 &
# 等 debug.log 里出现 "Debugging Instructions"，它会打印：playwright-cli attach tw-XXXXXX
playwright-cli attach tw-XXXXXX
playwright-cli -s=tw-XXXXXX pause-at reconnect.steps.ts:17
playwright-cli -s=tw-XXXXXX snapshot
playwright-cli -s=tw-XXXXXX click "getByTestId('tui-transcript-toggle')"
playwright-cli -s=tw-XXXXXX step-over        # 或 resume
```

- 运行会停在第一个页面调用（daemon 已起、scratch Project 已建好）。`--debug` 等价于 `--timeout=0 --workers=1 --max-failures=1`。
- Windows 上 `pause-at` 用裸文件名（`permission.steps.ts:17`），不要带 `steps/` 前缀。
- `--debug=cli` 失败时不会暂停而是直接退出——要在失败的 step 之前暂停。
- 把 `playwright-cli` 打印的 `### Ran Playwright code` 抄进 step。
- 结束：`npm run e2e:stop -- <绝对运行目录>`（从仓库根目录）按 `<run>/runner.pid` 杀掉 runner 的进程树和该运行还活着的 daemon。`playwright-cli close` 只是断开连接。

## 产物

- 截图：`<evidence>/<feature>--<scenario>--<nn>-<name>--<w>x<h>.png`（同时在 HTML 报告里）。
- HTML 报告：在 `packages/e2e` 里 `npx playwright show-report`。
- 失败 scenario 的 trace：`npx playwright show-trace test-results/<scenario>/trace.zip`。
- daemon 日志：`<run>/daemon-w0.log`。通过后运行目录会清空；失败或重试时整份保留。

## Reconnect 突发测量（GH-760）

不属于 `npm test` 或 Cucumber 套件：手机在慢网络上重连到一个有几百个会话的 daemon。需要先 `npm run build` 并 `npx playwright install chromium`。

```sh
npx tsx packages/e2e/perf/reconnect-burst.ts [--sessions 300 --live 40 --tabs 8 --cpu 6 --kbps 1000 --reconnects 10]
```

它起自己的 daemon（临时 `XDG_CONFIG_HOME` / `CLAUDE_CONFIG_DIR`、清掉 API key 变量、一个流式长回合的假 query），在 `--port + 1` 上起在 `--port` 的限速 TCP 代理后面，开一个 390×844、CPU 限速的 Chromium 页面，切断 socket 再重连若干次并报告指标。
