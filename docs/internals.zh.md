# 内部说明

README 的脚注：配置全表、事件模型、巡检与工具面。日常用法看 [README](../README.md)。

## 配置全表

```yaml
- id: dsh-dispatcher
  name: dsh-dispatcher
  config:
    defaultPreset: t1
    maxExec: 8
    maxQueued: 4
    allowedPresets: [t0, t1, t2, t3, t4, t5]
```

**改完配置要重启。** `cordis.patch.yml` 里的值在插件加载时读一次，热加载不一定把新值送到已经在跑的会话上；白名单和反向名单这类按会话装的东西尤其如此。

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `stateFile` | string | `dispatcher/tickets.jsonl` | 票日志路径，相对路径按 `DSH_HOME` 解析 |
| `store.backend` | string | `jsonl` | 票日志后端。`jsonl`（默认）一行一个事件、只追加；`sqlite` 把同一套事件存在 SQLite 文件里（`node:sqlite`，WAL，事务保证一次 append 整条可见）；`redis` 只留名字，选了在装载时报错，不会悄悄退回文件 |
| `store.file` | string | 空 | sqlite 库文件；空 = 跟着 `stateFile` 换后缀（`tickets.jsonl` → 同目录 `tickets.db`）。相对路径按 `DSH_HOME` 解析，`jsonl` 后端不看这一栏 |
| `snapshotFile` | string | 空 | 只读快照文件；空 = 跟日志同目录 |
| `snapshotEnabled` | boolean | `true` | 每次票变化后原子重写快照 |
| `snapshotRecentClosed` | number | `20` | 快照里额外带多少张已结票；`counts` 仍按全量算 |
| `defaultPreset` | string | 空 | 默认档，由 profile 给；配了空串且注册表也不给就拒绝开票 |
| `presetStrategy` | `llm` \| `static` | `llm` | `llm` 问一次小模型选档；`static` 直接用默认档 |
| `classifyModel` | string | `deepseek/deepseek-flash` | 选档模型，写成 `provider/model` |
| `classifyEffort` | string | `off` | 选档推理档；空串 = 路由默认 |
| `classifyTimeoutMs` | number | `30000` | 选档最多等多久，超时回落默认档。group/ds 在 effort=low 下光 reasoning 就要 8 秒，8000 必撞墙 |
| `commandHintModel` | string | `magpie/ustb-sal/deepseek-v4.1-flash` | 「这活要不要跑命令」的判定模型；斜杠前那段必须是宿主注册的 provider id |
| `commandHintEffort` | string | `low` | 命令判定的推理档；该路由没声明 `off`，取最低档 |
| `commandHintTimeoutMs` | number | `20000` | 命令判定最多等多久；比选档短一档，但同一条 reasoning 路由，4000 不够 |
| `geminiDecision.enabled` | boolean | `true` | 命令判定的第二层：强信号之后、大模型之前问本机 decision 模型；关着时一次请求都不发，顺序退回「强信号 → 大模型 → 词表」 |
| `geminiDecision.baseUrl` | string | `http://127.0.0.1:3425` | magpie 网关地址，路径固定 `/v1/systemone`；插件不读 key |
| `geminiDecision.model` | string | `gemini-decision-1` | 透传给网关的模型名 |
| `geminiDecision.timeoutMs` | number | `2000` | 单次请求超时；到点答案作废，落到大模型 |
| `geminiDecision.minConfidence` | number | `0.85` | 采信门槛（yes/no 都算）；低于它落到大模型 |
| `allowedPresets` | string[] | `[]` | 允许档位镜像，空 = 不校验；正常部署抄 profile 的 `allowedAgentPresets` |
| `commandKeywords` | string[] | 内置 17 词 | 「要跑命令」关键词兜底表，可改 |
| `rejectOnMismatch` | boolean | `true` | 选档一致性校验总开关 |
| `provider` | string | `spawn` | 传给 `startActivation` 的 provider 名 |
| `maxDepth` | number | `2` | 子会话深度；`1` = 子会话不能再派子会话 |
| `maxExec` | number | `8` | 同时在干的票上限：只数 `status=running` 且 `phase≠blocked` 的票 |
| `maxQueued` | number | `4` | 排队等放行的票上限：只数 `phase=queued` 的票；和执行名额各数各的，谁满说谁 |
| `maxOpen` | number | — | 已废弃：老配置还能加载（不报错），但不再参与计数，执行名额按 `maxExec` 默认 8 算 |
| `briefMaxColumns` | number | `34` | `brief` 显示列宽上限，汉字算 2 列 |
| `reportMaxChars` | number | `400` | 一份 `dispatch_report` 正文的字数上限，按 Unicode 码点算（汉字算 1，空白、标点、换行各算 1）；超了在落库前直接报错，文案给当前字数、超出多少和改法：长内容落文件（一次性证据放 `/tmp`，留档放仓库 `plans/` 或 `docs/`），报告里只写路径 + 摘要。`0` = 不限；只卡工具写入，auto 报告与旧报告不追溯 |
| `sweepMs` | number | `10000` | 巡检间隔，毫秒，最小 500；`0` 关定时器 |
| `sweepMinutes` | number | — | 已过时，改用 `sweepMs`；显式配了按 `×60000` 折算并 warn |
| `waitingMinutes` | number | `12` | `waiting` 满多久提醒一次 |
| `blockedMinutes` | number | `60` | `blocked` 满多久提醒一次 |
| `runningReminderMinutes` | number | `0` | `running` 隔多久提醒；`0` = 不提醒 |
| `freshMinutes` | number | `2` | `disposed` 后宽限多久才认子会话真没了 |
| `orphanBlockMinutes` | number | `10` | 发布会话不在活表时重派多少分钟后把票落成 `blocked`；`0` = 关闭兜底，退回一直重派 |
| `autoReport` | boolean | `true` | 一轮干完没报告时，把最后一段输出自动记成报告 |
| `noReportSignal` | boolean | `true` | 一轮干完一条报告都没有时，推一句「缺报告」 |
| `repeatWindowMinutes` | number | `10` | 同人同事在这个窗口内再开票视为重复 |
| `handoffPolicy` | boolean | `true` | 把派活规矩拼进主会话系统提示词；subagent 不注入 |
| `handoffPolicyText` | string | 内置那段 | 派活规矩原文，整段重写即可改口径 |
| `workerPrompt` | string | 空 | 所有 worker 共用的提示词段，追加在每只子会话的系统提示词里；空串（或全空白）= 不追加。跟 `handoffPolicyText` 各管一边：那份只给主会话 |
| `presets` | (string \| object)[] | `[]` | 按档追加的提示词：`"t1"` 只表示这档存在、不加文本；`{ name, promptSuffix }` 加一段，排在 `workerPrompt` 之后、空行相隔。档名对不上注册表的那条静默忽略 |
| `noWaitGuard` | boolean | `true` | 拦下会让主会话干等的调用；worker 不受影响 |
| `maxCommandMs` | number | `30000` | 单条命令最多占用主会话多久 |
| `maxWaitMs` | number | `5000` | `job_output` 最多占用主会话多久 |
| `routerRestrict` | boolean | `true` | 给每个非 worker 会话装 `routerTools` 白名单 |
| `routerEscapeFile` | string | `~/.dsh/no-restrict` | 这个文件存在时不装白名单 |
| `routerTools` | string[] | 见 `src/config.ts` | 主会话保留的全局工具名；`DEFAULT_ROUTER_TOOLS` 是唯一来源，这里不重复数字 |
| `extraRouterTools` | string[] | `[]` | 额外保留的全局工具名（MCP 之类），逐条点名 |
| `workerToolDeny` | boolean | `true` | 把 `workerDenyTools` 从 worker 的工具 schema 里摘掉 |
| `workerDenyTools` | string[] | 7 个名字 | worker 看不见写记忆工具，见 `DEFAULT_WORKER_DENY_TOOLS` |
| `workerPromptPrune` | boolean | `true` | 剪掉 worker 提示词里所有 `tool:*` / `mcp:*` 段 |
| `notifyScript` | string | 空（不推送） | `progress_note` 用的推送脚本；也可由环境变量 `DSH_NOTIFY_SCRIPT` 给默认值 |
| `notifyTimeoutMs` | number | `5000` | 一次推送最多等多久 |

## 票的存储与事件

一张票是一串 JSONL 事件，只追加、不改写。`status` 不是某条记录里的可变字段，而是某次 append 的 payload，读的时候由 `foldEvents` 折出最后那个值。事件种类：`published`、`spawned`、`spawn-failed`、`ended`、`idled`、`resumed`、`queued`、`delivered`、`reported`、`blocked`、`closed`，老日志的纯状态行按 `legacy/status` 读。读到半截行会跳过。

建票那一行还带一个排队序号 `seq`（日志里现有最大值 + 1），排队与放行的先后只认它：同一毫秒开的两张票 createdAt 一模一样，按 id 兜底会让 FIFO 抖。早期版本的票没有 `seq`，排序退回 `createdAt` 再按 id，老日志照常读。

写入者只有 desk 一个（`serialize` 串行队列），所以同一张票不会两路同时改。`desk` 之上分三层：`store/`（后端、日志、折叠）、`tickets/`（票的语义：开、关、报告、投递、巡检）、`index.ts`（插件接线与工具）。

## 状态与写入者

六个状态：`open`、`running`、`waiting`、`blocked`、`done`、`dropped`。前四个算还开着。名额分两本：`maxExec` 数正在干的（`running` 且没排队），`maxQueued` 数排队等放行的（`phase=queued`）。

- `dispatch_open`：建票写 `open`，起完子会话写 `running`
- `dispatch_block`：挂起，等人拍板（仅主会话有）
- `dispatch_close`：写 `done` 或 `dropped`，终态
- 插件订 `subagent/end`：票还挂在 `open` / `running` 上的，落成 `waiting`，`note` 记 `stopReason` 和报告条数——**绝不写 `done`**

worker 手上只有 `dispatch_report`，只往票里追加一行，改不了任何状态。所以「这张票怎么还挂在 running」要问主会话、问事件，别问子会话。

`waiting` 只说明「那个会话停了」，不说明交活。交没交活看票里有没有报告：一条都没有的 `waiting`，巡检按 `noReportSignal` / `waitingMinutes` 那档催。

## 两条队列

一张票带两条队列，都是日志里的行，重启丢不了：等 worker 收的消息（`dispatch_send`）和 worker 交回来的报告（`dispatch_report`）。每条有自己的 id 和 `delivered` 标记。

`dispatch_send` 在子会话活着且空闲时当场送达，否则排队，下一次空闲或巡检接着投。`dispatch_report` 不叫醒任何人、不推送：`dispatch_list` 只显示 `«n`（未读报告条数），正文由主会话用 `dispatch_read` 取，取走的当场记 `delivered`。

## 巡检

每 `sweepMs` 毫秒（默认 10 秒）看一遍未结票，按状态和停留时长发信号：

- `waiting` 满 `waitingMinutes`（默认 12）
- `blocked` 满 `blockedMinutes`（默认 60）
- `running` 满 `runningReminderMinutes`（默认 0，关）

节流指纹是 `票号:原因:statusSince`，同一轮只发一次；状态翻过一轮再回来能再来一次。巡检**只提醒、不改票**：不写 status、不写 note，也不替主会话收报告。

提醒分两条路。未读报告、一轮干完没交报告、干完或跑太久没收工，记成巡检事实，挂到 `system-prompt/assemble` 上作为动态上下文（`dispatcher:sweep`，`interpolate: false`）：宿主把它渲染成 runtime-context 快照，模型看见的是票台近况，不是使用方在说话。时间只写到五分钟粒度，同一状态反复渲染一字不差，KV 前缀缓存不跟着抖；`dispatch_list` / `dispatch_read` / `dispatch_close` 见过这张票之后，对应条目摘掉，没读的继续挂着。只有 `waiting` / `blocked` 超阈值才真去 `followup`，开头 `[sweep] `，并明说不是使用方在说话。

事实表只在内存里：进程重启后由巡检重新发现，过期提醒不会被读回来。worker 会话收不到这段上下文，群聊会话也收不到：判据是 `qqbot/prefs` 服务里 sessionId → 会话键的反查（`qqbot:<appId>:group:<peerId>`），宿主 `SessionHeader` 只有 `origin` / `agentPreset`，分不出群聊；非 qqbot 部署（没有这个服务）按主会话放行。唤醒（`waiting` / `blocked` 的 `followup`、冲突排队与放行、越界提醒）走同一只闸，只找主会话，跳过时 debug 记一行原因。

## 工具面：白名单与 worker 限制

`routerRestrict` 开着时，每个不是 worker 的会话一出现就挂 `tools.restrict({ allow: routerTools + extraRouterTools })`：票、派活、记忆、跟人说话的工具留着，写盘和 shell 全没了。名字必须跟注册的全局工具名一对一，`tools.restrict` 遇到不认识的名字会抛错，所以插件先对着注册表核一遍，把没人认的名字 warn 出来再剔掉。

MCP 工具不在默认名单里，也不会被通配：要留在主会话，得把每个注册名逐条写进 `extraRouterTools`，写错只换一行日志，不会带崩白名单。`~/.dsh/no-restrict` 存在时任何会话都不装白名单，删掉恢复；`routerRestrict: false` 是彻底关掉。

`workerToolDeny` 从 worker 的 schema 里摘掉写记忆的七个工具（`memory_save`、`memory_archive`、`memory_merge`、`memory_reflect`、`memory_split`、`memory_consolidate`、`memory_sleep`），`memory_recall` 和检索类照留。用 deny 而不是反向白名单，是因为 `tools.schemas()` 只投影全局层，按它算 allow 会把 preset 注册在 agent 层的工具一起摘掉，worker 直接残废。

`workerPromptPrune` 再剪掉 worker 提示词里所有 `tool:*` / `mcp:*` / `mcp-resource-servers` 段：worker 的工具面由档位决定，静态写死的清单一定跟它对不上，留着只是白烧 token。persona、plan policy 这些非工具段一概不碰。

## 只读出口

桌宠、指令和脚本别各自解析 `tickets.jsonl`，统一从这里出：

```bash
dsh-dispatcher tickets --json                  # 全部票
dsh-dispatcher tickets --json --open-only      # 只要未结票
dsh-dispatcher tickets --json --id t-abc       # 单票，查不到退出码 1
dsh-dispatcher tickets --json --recent 20      # 未结票 + 最近 20 张结票
dsh-dispatcher tickets --json --backend sqlite --db ~/.dsh/dispatcher/tickets.db
```

不传参时按 profile 配置里的 `store.backend` / `store.file` 选后端，跟进程内一致；默认仍是 `jsonl`。`--backend <jsonl|sqlite>` 显式挑后端，`--db <路径>` 等价于 `--backend sqlite` 并指定库文件（相对路径按 `DSH_HOME` 解析），`--state <路径>` 显式走 jsonl。`--backend jsonl` 和 `--db` 同时给会报错退出码 2；`redis` 会报未实现退出码 2。

`--json` 的形状固定，`v` 是 schema 版本，`counts` 按全量日志算、不受过滤影响。字段：`id`、`brief`、`goal`、`status`、`owner`、`createdAt` / `updatedAt` / `closedAt` / `statusSince`、`workerAlive`、`pendingInputs` / `pendingReports`、`reportsCount`、`ageMinutes`、`stale`、`epoch` / `epochReports`、`preset` / `presetSource`、`dir` / `note` / `device`。时间一律 ISO 8601（UTC）。

进程内用：`ctx.get('dispatcher/tickets')` 拿 `TicketReadout`，`payload(selection)` 给同样的 JSON，`select()` 给带 `goal` 的 `TicketView`，`get(id)` 查单张。

桌宠读文件：每次票写完，插件原子重写 `$DSH_HOME/dispatcher/tickets.snapshot.json`，内容是全部未结票 + 最近 `snapshotRecentClosed` 张结票，字段与 `--json` 一致。临时文件 + `rename`，读方任何时刻都只会读到完整的一份。
