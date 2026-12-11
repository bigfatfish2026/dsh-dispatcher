# dsh-dispatcher

[English](README.en.md) · 中文

给 DeepSeek Harness 用的派活插件：主会话负责回话，活交给子会话去做。

## 基本思想

主会话最贵的资源是「马上回话」。可它一旦自己埋头干活，人在那头就只能等。这个插件把长活从会话里挪出去，落成一张**票**：主会话说一句「开票」，插件挑档、起一个**子会话**（子代理会话）、把票写进日志，然后把控制权还给主会话——它接着聊，子会话在另一条会话里干。

票是这中间唯一的事实：谁在干、干到哪、交没交活，全记在票里，不看聊天记录。子会话只往票里写报告，改不了状态；状态由主会话改，或者由宿主事件（子会话结束）落成 `waiting`。所以「使用方在等」这件事，永远轮不到一个已经不在了的会话说了算。

![一次派活的时序（中文版）](docs/dispatcher-seq-open.zh.png)

图里是一条调用链：主会话只调一次 `dispatch_open`，票台拿这份意图去选档、校验、建票、起子会话，最后把票号和状态还给主会话——回执里没有 workerId，主会话看的是票，不是子会话。

## 怎么用

### 装

```sh
pnpm pack
dsh plugin --profile <name> add ./dsh-dispatcher-*.tgz
dsh --profile <name> --dump-config | grep 'dsh-dispatcher'
```

装完要重启实例才加载。票默认记在 `$DSH_HOME/dispatcher/tickets.jsonl`，一行一个事件，只追加。
想换 SQLite 就在 config 里给 `store.backend: sqlite`（可选 `store.file` 指定库文件，不给就跟着日志换 `.db` 后缀），CLI 和进程内都按这一栏走；切换、校验、回滚与验收基线见已归档的 runbook `~/fatfish/backups/switch-to-sqlite.md`（原 docs/switch-to-sqlite.md，切库已执行完）。
想再留一份到 PostgreSQL 就加 `store.pg.enabled: true`（默认落点 `127.0.0.1:5433/dsh` 的 `dispatcher` schema；密码从 `store.pg.passwordFile` 的 `passwordKey` 读，默认 `~/pg.env` 的 `POSTGRES_PASSWORD`）。双写期间 sqlite 仍是唯一事实源与读路径，pg 只异步补事件与投影：写失败只记日志、按 seq 水位退避重试，进程重启后接着补，`TicketBackend` 的同步接口一个都不改。

### 最小配置

```yaml
- id: dsh-dispatcher
  name: dsh-dispatcher
  config:
    defaultPreset: t1            # 必填：档位注册表里有的名字
    maxExec: 4                   # 同时在干的票上限，默认 8
    maxQueued: 2                 # 排队等放行的票上限，默认 4
    allowedPresets: [t0, t1, t2] # 选档校验用的镜像，空数组 = 不校验
```

全部配置项、默认值和事件模型都在 [docs/internals.zh.md](docs/internals.zh.md)，README 里不铺。

### 工具

| 工具 | 谁来调 | 干什么 |
|---|---|---|
| `dispatch_open` | 主会话 | 一步开票：挑档、起子会话、写票，回执给票号和当前未结数 |
| `dispatch_send` | 主会话 | 往票里追加一条给子会话的话；它活着且空闲就当场送到，否则排队 |
| `dispatch_read` | 主会话 | 读子会话交回来的报告，读完标记已读；省略 `id` 读所有还有未读的票。`limit` 是行数（默认 20），`maxChars` 是每行字数上限（可选，不传 = 不裁、整段返回） |
| `dispatch_list` | 主会话 | 列票：`!` 卡住、`»n` 子会话还没收到的消息、`«n` 还没读的报告 |
| `dispatch_block` | 主会话 | 等人拍板时把票挂起，写清在等什么 |
| `dispatch_close` | 主会话 | 收工：`done` 交活、`dropped` 不干了；排队消息作废、子会话停掉 |
| `dispatch_report` | 子会话 | 交一份报告，只追加一行，改不了票的状态 |
| `dispatch_declare` | 子会话 | 探路轮交 `plan` 和 `intent`；票号不用给，按调用者反查自己名下那张票，只追加不碰状态 |
| `dispatch_touch` | 子会话 | 报这一轮实际动过的文件，关票时对账；按路径合并，同样不能写到别人的票上 |
| `dispatch_log_action` | 主会话、子会话 | 记一步动作账：干了什么、怎么撤；只追加，不碰状态 |
| `progress_note` | 手工 | 一行进度直接推到手机，不叫醒会话、不写盘 |

开票只带 `origin`（谁提的）。`intent`（会碰哪些路径/服务/远端、能不能撤、预演过没过）和 `probe` 都不收：每张票一律先探路，没有不探路的快路径。第一轮子会话只有只读工具（没有 `write` / `edit` / `bash`），读完代码自己用 `dispatch_declare` 交 `plan` 和 `intent`，票台才放行执行。

探路窗口默认 2 分钟：到点还没等到声明就降级——票转 `planned`、标 `degraded`，投一轮「直接干、干完补一份声明」的任务书，不把票卡死在探路里。交上来的 `plan` 不会白交：摘要（200 字）和前 8 个文件（每个一句说明）写进执行轮任务书，执行子会话照着边界干，不用重新摸一遍。形状和审计细节在 [docs/revert-ledger.md](docs/revert-ledger.md)。

### 怎么填 `goal` 和 `brief`

`goal` 原话、完整地写，别缩写：子会话看不到主会话的上下文，也看不到使用方刚说的话。票号要写进去（它得用 `dispatch_report` 交活），打点要求、交活条件也写进去。

`brief` 是给小屏第二行的一句话，**必填**，默认最多 34 列（汉字算 2 列，约 17 个汉字），超了截断补「…」，空串、纯空白、纯标点会被直接拒。写「查 example PR 状态」这种，别写成一句完整的话。

### 票的状态

![一张票的完整生命周期（中文版）](docs/dispatcher-seq-lifecycle.zh.png)

六个状态：`open`、`running`、`waiting`、`blocked`、`done`、`dropped`。前四个算还开着；`waiting` 只是子会话那个会话停了，不代表交活——交没交活看票里有没有报告。

状态之外还有相位 `phase`：`planning` 是只读探路轮、`planned` 是声明交了等放行、`queued` 是撞了资源在排队、`running` 是正常干。`queued` 和 `blocked` 长得像，语义不一样：`blocked` 只表示等人拍板，只由主会话写；`queued` 表示在等资源，由票台自己写。排队分长短两档：超过 15 分钟算长等，把原来的子会话放掉，放行时新起一只、任务书带着上一轮的 `plan`；15 分钟以内算短等，子会话留着不动，省一次冷启动。

## 注意事项

**选档会被驳回。** 插件挑的档如果干不了这活，就不建票，`dispatch_open` 直接报错并告诉你该换哪档：「任务要执行命令，但 t2（只读）档没有 bash……建议改用 t0」。三条规则按顺序判：档在注册表里且装得上、档在 `allowedPresets` 里、要跑命令的档得真能跑命令。分类器会单独判断这轮要不要执行命令，漏了还有关键词兜底（「不许跑命令」这类否定分句不算）。`rejectOnMismatch: false` 关掉整道门。

**子会话不能写记忆。** 写记忆的七个工具从它的 schema 里摘掉了（`memory_save`、`memory_archive`、`memory_merge` 等），只许查。它也没有 `dispatch_block`——卡住就在报告里说清卡点，等人回话。

**巡检只提醒，不改票。** 默认 10 秒一轮（`sweepMs`）；dsh-timer 在时这一拍由 `dispatcher.sweep.tick` 驱动，拿不到 schedule 服务就回落到自己的 10 秒定时器（注册被拒、tick 断流也一样回落，日志里会写明当前谁在驱动）：未读报告、干完没收工、干完没交报告都只是主会话眼前的一条近况，看过那张票就撤；只有 `blocked` 挂满 60 分钟会真叫你。不替谁收报告，也不把票改成 `done`。名额分两本：`maxExec` 默认 8（正在干），`maxQueued` 默认 4（排队等放行），谁满说谁，不合并成一个总数；`done` / `dropped` 不占名额，一直挂着的票会一直占着名额。

**MCP 工具要逐条点名。** 主会话默认只保留白名单里的名字，MCP 工具既不在里面也不支持通配：想让它看见，就把每个注册名写进 `extraRouterTools`。写错一个名字只换一行告警，不会带崩白名单。

**改配置要重启。** 插件加载时读一次配置，热加载不保证把新值送到已经在跑的会话；白名单、反向名单这类按会话装的东西尤其如此。`~/.dsh/no-restrict` 这个文件存在时，所有会话都不装白名单。

**主会话手上没有 shell。** 白名单把写盘和 shell 收走了，等待守卫再拦住会干等的调用——这不是权限问题，是设计：要动手就派子会话，主会话只负责说清楚要干什么。

## 开发

```sh
pnpm install
pnpm test       # vitest
pnpm coverage   # vitest run --coverage，v8 provider
pnpm run typecheck
pnpm run build  # tsdown → lib/
```

## License

[MIT License](LICENSE) © 2026 bigfatfish2026.
