# Changelog

版本历史。条目只写改了什么，不记内部工单号与日期。

## Unreleased

### Added

票库可选 PostgreSQL 双写（`store.pg`，默认关）：`enabled: true` 时 `SqliteTicketStore` 外面包一层 `PgMirrorTicketStore`，读仍走 sqlite，写先同步落 sqlite 再按 `min(pg MAX(seq), sqlite MAX(seq))` 当水位异步把 events 行与 tickets 投影搬进 pg，事件、投影与 `lastSeq` 在同一个 pg 事务里提交。pg 连不上或写失败只记日志并按退避重试（同一错误不刷屏），重启后从水位继续追，不另建内存队列；`TicketBackend` 的 `location` / `changed` / `load` / `append` 签名与所有调用点不变。驱动是 node-postgres（新增依赖 `pg`），密码从 `store.pg.passwordFile` 的 `passwordKey` 读、不进日志。默认落点 `127.0.0.1:5433/dsh`、schema `dispatcher`、`~/pg.env`；CLI 只读票，不建镜像连接。驼峰列名（`ticketId` / `updatedAt` 等）在 SQL 里一律加引号，与既有 pg schema 对齐。

Tests: 新增 `tests/pg-mirror.test.ts` 7 条（双写内容一致、pg 写失败不阻塞、重启按水位追赶、pg 完全不可用时读到写照常、工厂开关、密码读取与配置校验）；`tests/pg-mirror-live.test.ts` 默认跳过，`DSH_PG_LIVE=1` 时把真库逐行镜像到临时 schema 对账（也可 `DSH_PG_SCHEMA=dispatcher` 对生产镜像目标跑增量）。

`dispatch_read` 新增参数 `maxChars`：每条报告的字符上限，默认**不裁**（不传就整段返回，按主人口径全文读入），传正数才按值截并在 `truncated` 里标着，传 `0` 或负数与不传同义。行数仍由 `limit` 管（默认 20）——几万字的长报告一行就回来，要收窄靠 `limit` 或显式给 `maxChars`。早先一版把默认定成每行 4000 字硬截、`maxChars: 0` 才放开，后来按主人口径改成默认不截、`maxChars` 作可选上限。

提示段按「这段讲哪些工具」判，不再按段名拼。新增配置 `promptSectionFamilies`（段名 → 工具 glob 表，默认 11 行），`tool:bili-notify` 现在认得 `bili_mentions` / `bili_replies` / `bili_comment_reply`，`tool:jobs` 认得 `job_*`，`tool:workflow` 认得 `subagent`——这三段以前因为段名凑不出成员而永远剪不掉。表外的 `tool:<group>` 段照旧按前缀/后缀判，`mcp:<server>` 照旧按自己的命名空间判。

裁剪判据的「工具可不可见」从 `assembly.tools` 换成**会话的工具面上限**：`assembly.tools` 是 restriction 之前的全量，拿它判等于每个段都「有成员可见」，一个都剪不掉；上限按 `ctx.tools.get(name, agent.ctx)` 逐个探（restriction 会读成 absent），全局名字取自插件 ctx 的 `tools.schemas()`。`src/router.ts` 拆出 `installAgentCore` / `installWorkerRestrict`，新增 `installPresetTrim`：挂了 preset 的会话（工具面归那档）现在也挂裁剪钩子，只剥对不上的说明段、不装任何 restriction，同一只会话重复 `agent/created` 只挂一遍。新增 `promptPruneLog`（默认 true）：裁剪批次变了才打一行 `[dispatcher] pruned N …，K 种：…`（按段名计数聚合，同一批再装配不再重复），不再一轮只打一次。

`[dispatcher]` 的 warn / info 同时写 stderr。`ctx.logger` 在本机不落 journald，提示段裁剪因此静默了好几周——现在 `journalctl --user -u dsh-qqbot | grep pruned` 能看见。

命令判定的第三层接入本机 gemini-decision 桥（方案 D2）：新增配置段 `geminiDecision`，开关 `geminiDecision.enabled` 默认 `false`，关着时一次请求都不发、结论与接入前逐字一致。打开后只在 `src/tickets/classify-command.ts` 的模型失败分支问一次桥（强信号和模型正常结论都不经过它）：桥判 yes 且 `confidence ≥ 0.85` 才替代关键词表，否则仍走 `commandKeywords`；单次请求超时 `2000ms`，超时 / 400 / 429 / 5xx / 坏 JSON / 形状不合法一律立刻回原分支，不重试。桥给的答案在插件侧做六项校验（2xx、answers 形状、choice 属于候选、probabilities 键集合与 criteria 全等、Σp 落在 1±1e-6、confidence 与 p[choice] 一致）。

交活环节加一道软提醒：`dispatch_report` 落库前拿票上的 `touched` 跟声明的 `intent.writes` / `intent.reads` 对一遍（`outOfScopePaths`，跟关票对账同一个口径，含合理产物白名单），差集非空时把「未声明的改动」几行拼在报告正文最前面，工具回执里也给同一份清单和补法（`dispatch_declare` 的 `intent.writes`，或再交一次带 `paths`，最多 50 条）。这一步只提醒、不拦交活：报告照常落库，票面 status / intent / touched 与 `outOfScope` 一个字节都不动，也不推通知——关票仍是唯一的记账与推送点，补了声明关票重算自然干净，不补才在关票时记一次最终账，同一张票不会因为交活多一条「收工时对不上账」。主会话在 `send` 里追加的允许范围只进排队消息、不进 `intent.writes`，所以那条路消不掉这条提醒，要改声明才算数。

### Changed

档位工具面改从 loader 的结构化 config 读，不再解析 YAML 文本。新增 `src/tickets/preset-catalog.ts`：扫 loader entry 的 `options.config`（`id` / `name` / `description` / `order` / `plugins`），`plugins[]` 里 `dsh-preset-toolset` 那行的 `allow` / `deny` 直接是字符串数组，多行按 allow 取交集、deny 取并集、再从交集里扣掉 deny。早先读 `registry.readDocument(id)` 拿 YAML 文本再正则找那行的路拆掉了——文本是渲染结果，补丁、缩进或表达式任何一处变样正则就悄悄算错，代价是放行一个干不了活的档。`disabled` 的 entry 跳过；同档名后出现的覆盖前一条并 warn；缺 `id`、`plugins` 不是数组、`allow` / `deny` 写坏（不是字符串数组、空数组、两样都没给）一律不猜：工具面回 `undefined`（不分档，不限制工具、全部工具可见）并 warn 一行。档位与工具面按档缓存，`tools/change` / `loader/config-update` 到了就重扫。

判据拼装也收在这里：config 新增 `criteria`（`labels` / `required` / `silent` / `expectedPresets`）。`labels` 把工具名 glob（只认 `*`，整名锚定、区分大小写）换成能力标签，数组顺序即输出顺序；`required` 是每档都该有的基线名字，缺了照算、由 `onMissing` 决定打不打 warn；`silent` 是不出标签的名字；`expectedPresets` 只当档数告警阈值，不补空档。工具名到标签的对应只在配置里留一份，代码不存第二份名单。新增 `composeCriteria` / `labelsFromAllow` 两个纯函数拼出「promptSuffix + 工具面（由 allow 生成）：有 …；无 …。」，空集合不占位。五种 warn 都以 `crit_` 开头、同一行只打一次：`crit_labels_missing`（没配 labels）、`crit_unknown_tool`（工具名没命中任何标签，也不是 required / silent）、`crit_missing_required`（`required.names` 里缺的名字）、`crit_presets_short`（扫到的档数少于 `expectedPresets`）、`crit_allow_empty`（只给了 deny，或 allow 被 deny 扣空）。取不到档位（目录为空、档没声明、toolset 读不出）一律降级为不分档并 warn，不静默。`PresetCriteriaSnapshot` 类型也收在这里定义一份，`publish.ts` 按 `import type` 引用，不再两边各留一份。

### Fixed

`[dispatcher] pruned` 不再每拍重复：`system-prompt/assemble` 每步都跑、裁剪结论一轮内不变，审计取样 98 行只有 5 种，全是同一批的重复。现在同一会话同一批只打一行，行内按段名计数聚合（`pruned 4 sections for hidden tools，4 种：tool:browser, mcp:github`，重复段名写 `tool:browser×2`），段顺序变化不触发新行，批次变了才再打；`promptPruneLog: false` 仍是整个绑定只打第一行。可见性判据与剪裁结果一个字节没动。

`[dispatcher] 选档驳回` / `[dispatcher] 执行轮选档驳回` 现在落 journald：两条前缀加进 `STDERR_MARKERS`。desk 早就在驳回时 `warn`，但 `ctx.logger` 本机不落 journald，journal 里数不到真实驳回次数。开票轮那行补 `publisher=<会话>`（票还没建），执行轮那行补 `票=<票号>`；正常开票/派活不经过这两行。驳回分支仍是 rule0 档不存在或工具面读不出、rule1 不在 `allowedPresets`、rule2 要跑命令却没 bash；「没有可用档位」与收票台名额满走别的出口。

Tests: 新增 prompt 聚合/去重 3 条、stderr 驳回前缀 1 条、正常开票不打驳回日志 1 条，并把执行轮驳回用例补上票号断言。

`dispatcher:sweep` 运行时上下文补上 `order: 130`：`PromptContext` 要求有限数字，这条从 waterfall 追加、绕过了 `systemPrompt.context()` 的注册校验，缺 order 时以 `NaN` 参与排序（现在靠「追加在最后、不再排序」才没露馅）。130 落在内置运行上下文（100–120）之后、宿主源码快照（200）之前；不改变当前快照顺序。`tests/sweep-snapshot.test.ts` 与 `tests/main-session.test.ts` 照旧按名字取 `.text`，全量 84 文件 1032 条全绿。

`dispatch_declare` 回执的 `resources` 少算：只合计了 `intent.impact` 的 paths / services / remotes 三栏，顶层 `intent.writes` / `intent.reads` 一条没算——子会话声明了写入边界，回执照样报 `resources: 0`，看起来像声明没落进去。现在四栏一起合计（writes / reads 取自 `intent` 顶层），`scanResources` 那道校验仍只做校验、不参与计数。沿用票上旧 intent 的场景仍按入参计数，口径待定。

收工对账把已声明的只读路径误报成越界：`dispatch_touch` 只收一个扁平 `paths`，这一轮读过的文件也一起报上来，而关票时只拿 `touched` 减 `intent.writes`，于是只读调研票收工时整轮读过的源码都被记成「动了没声明的资源」（一张只读调研票一次报了 9 处）。`outOfScopePaths` 现在同时减掉 `intent.reads`，与 writes 共用同一套归一化和目录边界判定，只报「既不在 writes 也不在 reads 里」的路径；没声明 reads 的老票口径不变，真写了没声明过的文件仍然照报。

提示段裁剪看不到真正发出去的工具：主会话工具面里没有 `bash` / `job_*` / `create_goal` / `workflow` / `browser_*` / `bilibili_*` / `mcp_*`，提示词里却一直留着这九段英文说明。两层一起修。①可见性判据从 `ctx.tools.get(name, agent.ctx)` 换成会话实际收到的 schema 投影：新增 `sentSurface(agent)`，走 `tools.schemas(agent.ctx)`（退 `definitions(agent.ctx)`，两者都没有才回落到原来的探针）。旧探针问的是会话自己的 scope，而 `dsh-tools` 的 `view()` 不对 `own` 层施加自己的 restriction，主会话 `restrict({allow:…})` 之后 `get("bash")` 照样返回，`tool:bash` 永远剪不掉；`schemas` 是 `definitions(...)` 的投影，只含 restriction 之后还在的名字，会话自己那层注册的也带在内，不比旧探针窄。②`pruneToolSections` 的剪裁词汇表只取 surface 与段 group，不再并入 allow 名单——旧实现里 `tool:web_search` 的正文提到 `web_fetch`、`tool:browser` 的正文提到 `read`，被段内名字反查按白名单救活。反查本身保留，只认这次真的发出去的名字。`pruneToolSections` 的 `allow` 参数随之删掉，调用方少传一个实参。

收工对账白名单补上票库实测仍误报的四类备份/日志形态（1015 条 `outOfScope` 重放里最后 28 条的成因，见 `docs/sweep-reconcile-misreport-2026-11-25.md` §5）：单数 `backup/`（`~/memory/backup/`、`~/fatfish/backup/` 都是单数，`mybackup/` 不吃）、手工备份目录 `.bak-t-<票号>/`（整路径通配，任意层级）、`.bak2` 后缀、不在 `logs/` 目录下的 `*.log` 文件。目录边界判定没动；业务源码照旧报。`tests/out-of-scope-allow.test.ts` 补 6 组用例（21 → 27 条），原来那条「`logs2/` 不吃 `logs/`」的样例从 `a.log` 换成 `a.txt`——`.log` 现在按后缀认，不靠目录段。

Tests: 全量 `npm test` 81 个文件 950 条全绿，`tsc --noEmit` 干净，`npm run build` 通过。

## 2.3.0

### Added

worker 提示词分成两段：`workerPrompt` 是一段所有 worker 共用的文本，`presets[].promptSuffix` 按档追加一段，两段都注入子会话的真·系统提示词（`system-prompt/assemble` 的 `dispatcher:worker-prompt` section），共用在前、档位在后、空行相隔；任一段为空就只剩另一段，两段都空连 section 都不加。不碰 `buildPrompt` 的任务书模板，也不覆盖主会话的 `handoffPolicyText`。`presets` 两种写法混用：`"t1"` 只表示这档存在、不追加，`{ name, promptSuffix }` 才带文本，档名对不上注册表的那条静默不生效。

新增 `dispatcher` 查票服务：`lookupTicket(id)` / `hasTicket(id)` 两个只读方法，给 dsh-backlog 挂工单前核票号。和 `dispatcher/tickets`（整份读数，给 `/tickets` 和桌宠）是两个口子，这个只给查票，不暴露 readout、log、desk 或任何能改状态的句柄；查不到返回 `null` / `false`，不抛错。

### Changed

巡检的 `waiting` 档改走 followup：票进 `waiting` 满 `waitingMinutes`（默认 20 分钟）不再只记一条巡检事实，而是真的叫醒一次——`waiting` 是「子会话停了、没人接」，只挂着的话主会话下一轮未必翻到。文案说清票号、停了多少分钟、这是巡检不是使用方在说话，并带上 `dispatch_read` / `dispatch_close` 两条收场路径；事实表里不再写 `waiting` 条目，一张票一轮只叫一次，`running` 那档仍只记事实。

### Fixed

巡检只进主会话：票台近况的快照（`dispatcher:sweep` 动态上下文）和巡检唤醒（`waiting` / `blocked` 的 followup、冲突排队与放行、越界提醒）从此只投给主会话，群聊会话一律跳过，跳过时在 debug 日志留一行原因。判据是 `qqbot/prefs` 服务里 sessionId → 会话键的反查（`qqbot:<appId>:group:<peerId>`），宿主 `SessionHeader` 本身只有 `origin` / `agentPreset`，分不出群聊；非 qqbot 部署（headless / TUI）没有这个服务，按主会话放行，只有 `origin === 'subagent'` 或键明说 `group` 才拦。

声明路径按票的 `dir` 归一化：`declare` 与 `touch` 的相对路径统一按票上那个 `dir` 解析成绝对路径落盘，回执回显「相对 → 绝对」；票上没有 `dir` 的相对路径原样保留、不按宿主 cwd 猜。`declare` 成功后当场重判排队票，不用白等下一次收工。降级票（探路超时、没等到声明）不再拿票的 `dir` 整片合成写锁，只取 `plan.files` 的父目录，没有 plan 就什么也不占——凭空占住整棵树、把别的票全挡死的那条路没了。显式声明的大根目录（`dir:/`、home、仓库根）仍然合法，但判定只降成 weak 并 warn 一行，写在里面的具体文件照旧强冲突。

### Docs

`docs/internals.zh.md` / `internals.en.md` 的配置表补上此前漏记的 `workerPrompt` 与 `presets`；README 中英两版的装包命令不再写死 tgz 版本号；`.gitignore` 补 `*.sqlite*`（盖住 `-wal` / `-shm`）与 `state/`；`package.json` 加 `pretest`（`test` 前先 `build`），`files` 带上 `docs/*.png`，README 里的时序图在 npm 上也能显示；源码注释与测试夹具里的内部称呼统一改成仓库本来的 `worker`，测试里写死的家目录路径换成临时目录或 `dir:<home>` 写法。

Tests: 全量 `npm test` 75 个文件 814 条全绿，`tsc --noEmit` 干净（`--noUnusedLocals --noUnusedParameters` 也干净），`npm run build` 通过。

## 2.2.1

### Added

探路声明成了票上意图的唯一入口：`dispatch_open` 不再收 `intent` / `probe`，每张票一律先起只读探路子会话，它用新工具 `dispatch_declare` 交 `plan`（摘要 + 文件清单）和 `intent`（writes / reads / impact / reversibility / dryRun / undo），票号不给、按调用者反查自己名下那张票，只追加不碰状态；收尾用新工具 `dispatch_touch` 报这一轮实际动过的文件，按路径合并，关票时对账。资源串认 `file:` / `dir:` / `git:` / `svc:` / `port:` / `dev:` 六个前缀，`git` 自动补仓库根；脏串（`cmd:`、`http:`、带说明的端口）只降级并 warn，不打断判定。探路窗口 2 分钟，到点没声明就转 `planned` 并标 `degraded`，投一轮「直接干、干完补声明」的任务书；交过的 `plan` 摘要（200 字）与前 8 个文件（每个一句）写进执行轮任务书，执行子会话不用重新摸边界。

冲突判定落在 `src/tickets/conflict.ts`：同一资源强冲突，`dir` 祖孙与 `svc` / `port` / `dev` 同类判 weak，同 repo 不同 worktree 按 git 两模式判（都没声明 worktree 算强冲突、各声明不同 worktree 降回文件级）；撞资源的票进 `phase=queued` 排队，由票台按 FIFO 放行，`status=blocked` 从此只表示「等人拍板」。

### Changed

生命周期收口：巡检每拍补一次漏唤醒兜底（对手票终态 / 不在日志 / worker 不在活表就放行）、排队超过 15 分钟放掉原 worker 并在放行时新起一只、越界除回执外经 notifier 推一句、删掉 189 行无调用者的 `src/zombie.ts` 与 21 条测试。`apply()` 拆成五个安装器（Prompt / Store / Restrict / Tools / Desk），1420 行收到 171 行；协议常量与配置默认值单点化到 `src/protocol.ts` / `src/defaults.ts`，工具名、状态与相位、写类工具名单、`34/20/60` 和名额默认值不再各写一份。接入 v8 覆盖率（`pnpm coverage`），cli 的兜底告警跟着走默认值。这 18 条里 apply 拆分与大纲同步那 6 条落在 `v2.2.1` tag 之后，一并记在本条目，下次发版不再重复记。

### Fixed

三个审计点：`delivered` 在 `phase=planning` 时不再把票推成 `running`（否则 idle 不落 `idled`、不派执行轮，只能等探路降级兜底）；`dispatch_report` 改成和 `declare` / `touch` 同一套归属反查，别人的票写不进来；planned 的票补兜底放行，探路轮 idle 不再静默。等待守卫改从 `tools` 服务取，不再吃不到工具面。

### Docs

`docs/revert-ledger.md` 落地（intent 入口从 `dispatch_open` 挪到 `dispatch_declare`）；README 中英两版同步探路窗口、`phase` 与长短等、`maxExec` / `maxQueued` 两本账和 `pnpm coverage`；`docs/sequences.py` 重画四张时序图，open 图补「探路 → declare → 放行」，lifecycle 图补「`queued` 排队」。

Tests: 69 个文件 745 条全绿，`tsc --noEmit` 干净，`pnpm run build` 通过。

## 2.2.0

### Added

票事件写入走 dsh-events，直写路径保留作退化：`TicketLog` 在 commit 时惰性探测 `events` 服务，拿到就用、拿不到回直写，探测结果只缓存服务对象、不缓存「暂时没有」；publish 带上票号，`foldTicket` 不再翻 payload 兜底。

巡检换驱动源：`dispatcher.sweep.tick` 定义并订阅，`schedule` 服务在时注册规则，注册成功才停自己的 `setInterval`；schedule 不在、注册被拒、tick 断流三条路各自回落并留一行日志。另挂 `internal/service` 监听，schedule 就绪当场 reconcile，监听器整只包 try/catch（dsh-events 的 emit 不兜错，抛出来会弄挂 timer 的 apply）。

### Fixed

`clock.setInterval` 改成 unref；schedule 缺席时日志按情况分开写，watchdog 在监听挂着却一次事件没收到时从 3 个周期收紧到 10 分钟，并顺手用 `schedule.list()` 核一遍规则还在不在。

### Changed

许可证统一为 MIT，版权人改为 bigfatfish2026。

Tests: 全量 `pnpm test` 与 `tsc --noEmit` 全绿；当时条数未单独记账，2.2.1 收在 69 个文件 745 条。

## 2.1.1

### Changed

提示词里的称呼改硬：主会话提到执行任务的子会话一律写「子会话」，禁用「她」「它」「那只」「agent」这些第三人称，同时有多只写「几个子会话」，措辞写明「这是硬规则，不是建议」。`personaPrefix`、`personaSuffix`、`handoffPolicyText` 三处同步（profile 覆盖 + 本仓默认值），其余条款一字未动。

Tests: 全量 `npm test` 40 个文件 464 条全绿，`tsc --noEmit` 干净，`npm run build` 通过。

## 2.1.0

### Added

sqlite 存储后端可选（默认仍 jsonl），票 CLI 跟 `store.backend` 走：`config` 多了 `store.backend`（`jsonl` | `sqlite`）与 `store.sqlite.path`，选 sqlite 时票台读写 `~/.dsh/dispatcher/tickets.db`（WAL），事件表与 `meta` 里的 `schema_version` / `lastSeq` 对齐 jsonl 的序号；老库用 `scripts/migrate-to-sqlite.ts` 一次性搬，`scripts/verify-after-switch.sh` 做切换后验收。`tickets` CLI 不再写死 jsonl，读 profile 的 `store.backend`，也可用 `--backend` / `--db` 临时覆盖；默认配置不变，不切就跟 2.0.1 一样跑 jsonl。

Tests: 新增 `tests/sqlite-backend.test.ts`、`tests/sqlite-crash.test.ts`（落盘与崩溃恢复）、`tests/migrate.test.ts`、`tests/cli-backend.test.ts`（CLI 跟后端），`tests/store-backend.test.ts` 补后端解析；全量 `npm test` 见发版记录。

## 2.0.1

### Fixed

修「翻日志/解压/查会话记录被判成只读档」：三处一起改。分类器 prompt 把原来那句「只读看文件、只查记忆都算 no」换成硬判据——跑 bash/脚本、grep/find/sed/awk、zstd/gzip 解压、journalctl/systemctl、git、ps/top、curl、编译、跑测试、统计排序去重都算要命令；日志、会话记录、备份包不是普通文本，查它们必须用命令；只有读普通文本/图片、查记忆、网页搜索才算不用命令，拿不准就 yes + t1。选档守卫 rule2 不再信 `needsCommand === false`：false 时也跑关键词，任务书里出现命令类词就按矛盾驳回，错误信息点名命中的词（「任务书里出现命令类词「grep」，判成不需要执行命令」）；undefined 维持原样只走关键词兜底。默认关键词表补 15 个：grep、zstd、gunzip、sed、awk、curl、journalctl、解压、日志、会话记录、cat、排序、统计、跑一遍、执行（拉丁词整词、大小写不敏感，`digit`/`category`/`dispatch_report` 不误伤；「读 README」不含「日志」不拦）。

Tests: `tests/preset-guard.test.ts` 新增 5 条（新词表逐词、三条 false+命令词驳回、三条只读负例放行、false+有 bash 放行），`tests/classify.test.ts` 新增 5 条（4 条 NEEDS_COMMAND 格式契约：grep 会话→yes、README/记忆/放歌→no；1 条新 prompt 四例断言）并按新 prompt 更新旧断言。全量 36 个文件 421 条全绿，`tsc --noEmit` 干净，`npm run build` 通过。

## 2.0.0

### Added

选档一致性校验：分类器挑了干不了这活的档，就不开票。原来「任务要跑命令、档里没有 bash」也能开出票来，子会话一上手就撞墙，票挂在小屏上等人收尸。现在档定了、票还没建之前过三道规则，按顺序判：档在注册表里且声明的工具面读得到（`preset-guard.ts` 解 `dsh-preset-toolset` 的 allow/deny；读不到按「档装不上」驳回，不猜）、档在 `allowedPresets` 里（空数组 = 不校验）、要跑命令的活必须落在真有命令工具的档上。驳回抛 `PresetRejectedError`，`dispatch_open` 把规则、档名、原因和建议档一起报回去；票一个事件都不写，日志留一行 `选档驳回 rule=… preset=… source=… brief=… goal=… 原因=…`。

「要不要跑命令」是三态：分类器的 JSON 多一个 `needs_command`（true 必须查、false 不查关键词、缺失走兜底），关键词表 `commandKeywords`（默认 17 个，含否定的分句先剔掉——「不许跑命令」不算），命中且档里没命令工具就驳回，命中的词写进日志方便调表。`rejectOnMismatch` 默认开，关掉回到早先的裸选。

`allowedPresets` 是从 profile 手抄的镜像，插件读不到 `tool-subagent.allowedAgentPresets`，所以装载时对一遍注册表，抄错的名字 warn 一行。档位工具面按 id 缓存，`tools/change`（MCP 上下线）清空；宿主注册表没有 `readDocument` 这一口的老版本只 warn 一次，然后只查档名——门少一道，但不拿没依据的猜测驳回。

Tests: 新增 `tests/preset-guard.test.ts` 22 条（三条规则、否定分句、关键词边界、建议档、错误文案），`tests/preset-guard-desk.test.ts` 8 条（驳回不落盘、关掉开关恢复裸选、缓存与 warn 次数）。全量 36 个文件 411 条全绿，`tsc --noEmit` 干净。

### Changed

巡检提醒不再冒充使用方说话。根子是投递通道：`followup` 注进主会话的是一条 user 消息，模型看见的和使用方打的字一模一样；旧文案还写着「要看看就用 dispatch_read」，读起来就是使用方下的命令，主会话于是回头对着提醒回话。现在 reportArrived / waiting / running / noReport 四类只记成「巡检事实」（`sweep-facts.ts`），挂到 `system-prompt/assemble` 上作为动态上下文 `dispatcher:sweep`：宿主把它渲染成 runtime-context 快照，模型看见的是票台近况，不是谁在说话。文本以 `dsh-dispatcher 巡检：…不是使用方在说话。` 开头，一张票一行，陈述句，不点工具名；时间只写到五分钟粒度，同一状态反复渲染一字不差，KV 前缀缓存不跟着抖。`interpolate: false`，票的 brief 里有 `{{…}}` 也不会被当成提示词变量。worker 会话（`header.origin === 'subagent'`）跳过这段上下文。

读过就撤：`dispatch_read` / `dispatch_close` 和 `dispatch_list` 见过哪张票，就把对应条目摘掉，没读的继续挂着。摘在工具层而不是 `desk.list()` 里——小屏和 readout 的轮询也走 `desk.list()`，不能让它们替人「读过」。只有 `blocked` 超阈值真去 `followup`，开头 `[sweep] `，第二句明说「这是巡检提醒，不是使用方在说话，看情况处理，不用回我」；宿主没有动态上下文这一口时其余三类退回唤醒，同样带前缀。事实表只在内存里，进程重启后由巡检重新发现，过期提醒不会被读回来。

Tests: 新增 `tests/notify-facts.test.ts` 9 条（四类零 followup、blocked 唤醒文案、五分钟窗口内文本不变、`forget` 摘条目），`tests/sweep-snapshot.test.ts` 6 条（快照含票号、worker 不收、list/read/close 后条目消失、两次装配逐字相同）；`tests/handoff-policy.test.ts` 改成按追加段名断言，不再数 hook 个数。全量 36 个文件 411 条全绿，`tsc --noEmit` 干净。

### Docs

只动文档和图，不动运行时。README 从 276/267 行收到 92 行，只留三块：基本思想、怎么用、注意事项；配置全表、事件模型、巡检与工具面挪进 `docs/internals.zh.md` / `docs/internals.en.md`（各 125 行）。

README 里原来挂的两张图（`worker-ticket-lifecycle.zh/en.png` 泳道图、`ticket-state-machine.zh/en.png` 状态机图）画于 11-02 / 11-03，讲的还是 `dispatch_touch`、`dispatch_sweep` 那套已经不存在的工具面和 5 分钟巡检、复活闸门，图上还引着一批早已失效的 `index.ts` 行号。换成按 2.0 实现重画的四张时序图：`dispatcher-seq-open.zh/en.png`（一次派活：`dispatch_open` → 票台选档、校验、建票、spawn → 回执里没有 workerId）和 `dispatcher-seq-lifecycle.zh/en.png`（一张票的全程：报告、读报告、落到 `waiting`、`dispatch_send` 回 `running`、`blocked` 进出、每 10 秒巡检把四类事实写进动态上下文且只有 `blocked` 过阈值才发一条 `[sweep]` 提醒、`dispatch_close` 收工、收工后再派活被拒）。

绘图脚本收进仓：`docs/sequences.py`，中英共用一套布局、只切文案，`python3 docs/sequences.py [zh|en|all]` 重出四张；自带两道自检（图上不许出现 2.0 删掉的三个玩具名、正文越框自动回缩字号，缩过头退非零）。旧的六个文件（两张图 × 中英 + 两个绘图脚本）删除，README 中英两版的图片引用和图注同步改掉。

### Fixed

只动测试，不动运行时。`tests/index.test.ts` 里两处「开票后按顺序比 id」的断言（第 139、154 行）撞上同一毫秒的票号：票 id 是 `t-<毫秒 36 进制>-<4 位随机盐>`，两张票落在同一毫秒时时间戳段相同，`list()` 的兜底排序按 id 字典序，先后由随机盐决定，与插入顺序无关。本机复跑该文件 8 次红 5 次，CI 也挂在这一步（`pnpm test`）。断言改成两边都 `.sort()` 后比，仍然精确比「两张、两个具体 id」，只放弃无意义的同毫秒先后；`list()` 的 createdAt→id 排序契约一行没改。验证：该文件连跑 12 次全绿，全量 `npx vitest run` 两次 411 条全绿，`tsc --noEmit` 干净。

## 1.5.0


### Added

新增 `dispatch_reports`：报告正文终于有人读得到。此前一次报告回灌之后，巡检和 `announce` 都不再往主会话送正文，主会话手上却只剩 `dispatch_list` 里的 `«n` ——数字看得见、内容拿不到，等于每张票都得靠 worker 自己 `send_message` 喊一声。

新工具插在 `dispatch_report` 后面：入参 `id?`（省略＝所有还有未读的未结票，已关票要按 id 点名）、`limit?`（默认 10、上限 50）、`includeRead?`（默认 false，只给未读；没有 `unreadOnly` 这种反义开关）。返回 `{tickets:[{id,status,goal,unread,reports:[{n,id,at,text,read,truncated?}]}],returned,markedRead}`：`n` 是这张票完整报告列表里的 1 起序号，同一份报告永远同一个号；`text` 超 4000 字截断并标 `truncated`（按码点切，不劈开代理对）。

只把这一轮真正返回的条目记已读，被 `limit` 挡下的一条不标——`unread` 是读完之后的剩余数，下一轮取到的条数跟它严格对齐，读完归零。写回走 `store.quietly(() => store.markDelivered(...))`，`delivered` 事件落在 `handleTicketEvent` 的 default 分支上空转，不自激。

僵尸指纹是 `reports.length|lastActivity|status`（`zombie.ts:84-86`）：标已读只追加一条 `delivered`，三个分量一个都没动，读报告不会引出假提醒，测试里拿 `evaluateZombies` 前后比过指纹。

接线：`DEFAULT_ROUTER_TOOLS` 和 `WORKER_FORBIDDEN_TOOLS` 都加上 `dispatch_reports`（worker 读了自己那张票上的报告，`«n` 就被它悄悄清掉，主会话还以为没人交活）。顺手改了两处自相矛盾的描述：`dispatch_report` 原来写「主会话下一轮或巡检会读到」（巡检根本不读报告），改成「用 `dispatch_reports` 读，读完才算读过」；`dispatch_sweep` 里的「read those with `dispatch_list`」也指向新工具。

Tests: 新增 `tests/reports-tool.test.ts` 8 条（未读过滤+读完 `«n` 归零、`limit` 挡下的不标记且下一轮接着读、`includeRead` 带全历史且不重复记账、省略 id 跨票取且不碰已关票、已关票按 id 读已读正文、4000 字截断且不截的不带 `truncated`、坏票 id 报错、读报告前后僵尸指纹不变）。全量 23 个文件 241 条全绿，`tsc --noEmit` 干净，`pnpm build` 通过。

票存储抽出后端接口。原来 `src/store.ts` 一个文件里既折票又直接 `openSync/writeSync` 写 jsonl，换个存储得把业务跟着改一遍。现在分成三层：`src/store/backend.ts` 是契约（`TicketBackend` 只有 `location` / `changed()` / `load()` / `append(event)` 四个原语，业务语义全留在门面上），`src/store/jsonl.ts` 的 `JsonlTicketStore` 是今天唯一的实现，`TicketStore` 只持有接口实例。开票、改状态、排 input、追加报告、标已读、清已关票的报告，统统是 `append()` 一条不可变事件——接 redis/sqlite 只要实现「读全量 + 原子追加 + 变更探测」，业务代码一行不改。

配置新增 `store.backend`（默认 `jsonl`）。`redis` / `sqlite` 现在只认名字，选了在装载时抛「还没实现」，不会悄悄退回文件。日志格式、路径解析（相对 `DSH_HOME`）、一次 `writeSync` 追加、坏行跳过全部原样，老数据不用迁移。接口顶部写了五条后端验收标准：追加线性化/单写者、事件不可变、fold 可重放、崩溃后可恢复、`changed()` 只是优化。

Tests: 新增 `tests/store-backend.test.ts` 5 条（默认实例化 jsonl 且路径原样、redis/sqlite 抛未实现、错名报错、内存后端跑完整业务且与整份 fold 一致、门面自己的写让 `changed()` 归零）。全量 22 个文件 233 条全绿，`tsc --noEmit` 干净，`pnpm build` 通过。

票的 owner 拆成两栏：`owner` 是人话标签（屏幕上显示的就是它，「t4 查 example PR」这种），新增可选 `ownerId` 存 spawn 返回的会话 id（uuid，`session-` 前缀也行）。背景是旧规矩：巡检只能从自由文本 owner 里抽 ≥6 位 hex 片段去活表比对，主会话写中文标签就抽不出来，`worker-gone` 永远不触发，票只能等 20 分钟 `silent`。

`dispatch_open` 带 `ownerId` 时开票前先查一次活表：不在表里直接拒绝开票（提示「ownerId 不在活表，可能是填错了或子会话已经结束」），一个事件都不写；查不到 agents 服务（没 get、或活表空着）时放行并记一条 warn。巡检那侧 `agentAlive` 多一个 `exact` 档：`ownerId` 存在就只按 `idVariants` 的几种写法精确比对，扫完没有就是 `false`，不再受 `hasIdFragment` 那道门限制；`worker-gone` 的其它条件（2 分钟新建宽限）原样。`subagent/end` 对票、以及把排队消息递回 worker 也优先用 `ownerId`。老票没有这个字段，`foldEvents` 读到就是 undefined，完全走旧路径。巡检仍然只推提醒、绝不写票状态。

Tests: 新增 `tests/owner-id.test.ts` 10 条（fold 认字段、ownerId 命中活表开票、带前缀、不在活表拒开票且不落盘、没有 get 时放行并记日志、3 分钟 worker-gone、命中不推、老票中文标签仍 silent、老票短 hex 仍 worker-gone、subagent/end 按 ownerId 落 waiting）。全量 19 个文件 216 条全绿，typecheck 干净。

worker subagent 的提示词也过一遍剪枝。原来只有主会话走 `bindPromptFilter`（`bindWorkerDeny` 那条分支没装），所以各插件无条件写进提示词的工具说明段（`tool:*`、`mcp:*`、`mcp-resource-servers`）在每条子会话里都吃满：browser 329 字、bilibili 370、bili_notify 379、jobs 384、goal 530、workflow 327、mcp-resource-servers 165、mcp:github 1828，合计 4312 字 ≈ 940 token。

口径跟主会话反着：worker 手上有什么工具由档位决定，静态清单一定对不上，所以**整族全剪**，不判断某个工具还在不在。判据没另写一套，`pruneToolSections` / `sectionToolFamily` 原样复用，只加一个 `dropAllToolSections` 开关；persona、plan policy、手递手规程这些非工具段照旧不碰。剪枝一次装、不跟着 `tools/change` 重装（结论跟 deny 名单无关），disposer 挂在 agent scope 上（`dsh-dispatcher.worker-prompt`），跟 `bindWorkerDeny` 一样撤得干净。

新增配置 `workerPromptPrune`（boolean，默认 `true`），关掉就回退到插件自己装配的原样；它跟 `workerToolDeny` 独立，一个管手上有什么工具，一个管提示词里还写不写。主会话路径一个字没改。

Tests: `tests/prompt.test.ts` 加 3 条（全剪、非工具段留着、无可剪时原样返回），`tests/router.test.ts` 加 worker prompt prune 一组 5 条（全剪、只装一次并随 scope 撤掉、没 deny 名单也剪、`pruneWorkerPrompt: false` 不剪、主会话同一份 assembly 仍旧只剪被藏起来的段），`tests/apply.test.ts` 加 2 条把开关独立性钉在 `apply` 那层（`workerToolDeny: false` 时提示词照样剪、`workerPromptPrune: false` 时 deny 照装但提示词不碰）。全量 16 个文件 185 条全绿，typecheck 干净。

### Changed

主会话白名单里不再写死别的插件注册的工具名。`DEFAULT_ROUTER_TOOLS` 摘掉四项（一个发文件的、三个小屏的），32 项；`qqPrefsPath` 的默认值也从一串路径改成空字符串。这个仓库只讲自己的口径：谁家的工具该留在主会话、会话映射文件放在哪，都由 operator 在 cordis.yml 里点名。

新的 `extraRouterTools`（string[]，默认空）接在 `routerTools` 后面，两段由 `routerAllowList()` 合并成一个 allow 表：顺序保留、重复丢掉、空串跳过，名字原样透传，没注册的仍旧是 router 丢掉并告警。`qqPrefsPath` 为空时不读盘，`resolveOwnerSession()` 直接给空，使用方会话只能由 `ownerSessionId` 明确指定——这是缺省语义，不是坏掉。

行为等价靠配置：装它的那份 profile 的 `cordis.patch.yml` 里，dispatcher 那块补上 `extraRouterTools` 四项和 `qqPrefsPath` 的原路径，主会话拿到的工具和以前一样。

Tests: `tests/router-allow-list.test.ts` 9 条——缺省时白名单等于 `DEFAULT_ROUTER_TOOLS`、配了 extras 原样接在后面、重复不出现两次、空串不进表、两段都空就是空、`Config({})` 的 `extraRouterTools` / `qqPrefsPath` 缺省值、给了值原样读进来。全量 15 个文件 164 条全绿，typecheck 干净。

### Fixed

短标签 owner 的僵尸票不再得等满 20 分钟。原来 `zombie.ts` 先拿 `looksLikeSessionId` 卡一道：owner 不像 uuid 就连活表都不查，`worker-gone` 整条快路被跳过，`subagent 34b183b9` 这种短标签票只能退到 `silent` 慢路。

现在判活不看形态，看「owner 里有没有能拿去比对的东西」：`idVariants` / `matchesId` / `hexFragments` 从 `src/index.ts` 抽到新文件 `src/ids.ts`（`subagent/end` 收票和判活共用同一份，不再各留一套），`agentAlive` 拿 owner 逐个比对活表——先按 `session-` 前缀归一，再拿 ≥6 位 uuid 片段做前缀比对。扫完确实没有这个会话才判 `worker-gone`，短标签票也能立刻判死。慢路原样保留：匹配不上但长时间没动静的，照样按 `silent` 推。

「对不上」和「没有这个会话」分开：`hasIdFragment()` 抽不出片段的纯文字标签（`小丙`、`重启子会话`、`fix-check-1`）不再当成 dead——活表里没有它只说明没法比，否则刚派出去的活当场变僵尸。`agentAlive` 在活表为空（服务还没就绪）时也返回 `undefined`，不判死。sweep 不写票 status 这条一个字没动。

Tests: 新增 `tests/ids.test.ts` 11 条（前缀归一、片段前缀、大小写、6 位阈值、纯中文不匹配、`hasIdFragment`），`tests/zombie-owner-match.test.ts` 10 条（短标签命中活会话不判、扫不到立刻 `worker-gone`、中文标签不误判、挂久了仍走 `silent`、full uuid 行为不变、新建 2 分钟宽限、活表空不判死、纯中文防住手滑的 `false`，外加两条 `apply` 端到端：sweep 只推该死的那张、活表里都在就一条不推）。全量 18 个文件 206 条全绿，`tsc --noEmit` 干净。README 中英两份和 `docs/worker-ticket-lifecycle` 图同步。

## 1.4.0

### Changed

`dispatch_open` 的 `brief` 从可选改成**必填**。1.3.0 里它是可选的，不传就从 `goal` 首句派生一句；实际跑下来主会话开票时懒得写，几乎全走回落，小屏第二行于是又变回被截断、挂着省略号的 `goal`，这个字段等于白加。

两道关都拦：`parameters.brief` 进 `required` 列表，不传就在 schema 这层被拒（`missing required property "brief"`）；传了但只是空串、纯空白、纯标点或纯符号，`execute` 里用新增的 `store.ts` 导出 `briefIsBlank()`（`/^[\s\p{P}\p{S}]*$/u`）判掉，报错「brief 必填，写一句 34 列以内的短话（汉字按 2 列算，约 17 个汉字）」，列数和汉字数跟着 `briefMaxColumns` 走，票不落盘。这两条路径都不会再静默派生。

`briefOf()` 的派生回落**保留**，但它从此只服务读取侧：老 `tickets.jsonl` 里的票没有 `brief` 字段，`foldEvents` 折叠时字段仍然留空，`dispatch_list` / 小屏 / `toView` 靠 `briefOf()` 现算一句兜住。所以是「写入必填、读取回落」两套路径，`deriveBrief()` 的注释也改了，写明它只剩下 `briefOf()` 一个调用方。

超长策略不变，还是 1.3.0 那套：截断预算先扣掉「…」的 2 列，正文切到 32 列，总宽正好 34 列顶格——不是「切到 33 再补 …」，那样总宽会到 35，小屏把最后一个字裁掉一半。调用方传进来的 brief 依然按当前上限再截一次。

Tests: `tests/brief.test.ts` 17 条。新增/改写——不传 brief 报错且不落盘、空串 / 纯空白 / 纯标点（`。`、`…… ！？`、`—— 、`）全部报错且一个事件都没写、报错文案带上配置的列数与汉字数、正好 34 列原样保留不加省略号、35 列被切成 16 汉字 + 「…」且总宽正好 34、`briefMaxColumns` 调小后照样截得更短；老票那组不变（无字段折叠、派生兜底、`dispatch_list` 拿到派生值、后续事件补字段不丢）。全量 `npm test` 12 个文件 140 条全绿，`npm run typecheck` 干净。

## 1.3.0

### Added

票多了一个可选字段 `brief`：给小屏桌宠第二行用的一句短摘要，因为完整的 `goal` 是一段任务书，屏上塞不下。

长度上限是显示列宽而不是字符数：一个汉字算 2 列、半角算 1 列，默认 34 列 = 17 个汉字，超出的部分截断并补一个「…」。这个数字是 `src/store.ts` 的 `BRIEF_MAX_COLUMNS` 常量，`briefMaxColumns` 配置项的默认值引用它，改一处就动全局。

这个默认值来自实测而不是估计：小屏实测量出第二行是 10px 字号、可用宽 172px，能放 17 个汉字或 28 个 ASCII 字符。初版先按 20 列（10 个汉字）占位，量出结果后按汉字钉到 17×2=34 列；纯 ASCII 的 brief 在 28 列左右就自然结束了，顶不到 34。同一版还顺手把省略号的宽度算清了：截断预算给它留 2 列，`charColumns` 也必须按 2 列计，不然截完总宽会比上限少一列。

`dispatch_open` 新增 `brief` 参数，调用方可以直接给一句；不传就从 `goal` 派生——取首句、去掉首尾标点、压掉多余空格、按列宽截断。传进来的 `brief` 也按当前上限再截一次，所以上限调小以后老日志里的长句不会把第二行撑破。`TicketSnapshot`、`TicketEvent`、`TicketView` 与 `dispatch_list` 的输出都带上这个字段。

旧日志里没有 `brief` 的行照旧能读：`foldEvents` 折叠时字段留空、不报错，读取侧用 `briefOf(ticket)` 现算一遍当兜底，`dispatch_list` 返回的每一行都有一句能直接上屏的 `brief`。两份 README 各加了一节说明和配置项。

Tests: `tests/brief.test.ts` 13 条——首句提取与标点清理、短 goal 原样保留、17 汉字刚好顶格、超长截断成 16 汉字 + 省略号且总宽正好 34 列、半角文本按 1 列计、`briefMaxColumns` 变小时截得更短、`dispatch_open` 传了 `brief` 落盘、没传自动派生、传超了被截、老票无字段折叠不崩、老票派生兜底、老票通过 `dispatch_list` 拿到派生值、后续事件补字段不丢。

## 1.2.1

### Fixed

a scheduled sweep replayed every ticket's backlog of reports to the main session as one enormous message. A worker hands its report back with `send_message`, so the sweep has never been the one delivering those entries: their `delivered` flag stays `false` for the life of the ticket, and the collection step did not look at status, so a finished ticket counted as "pending reports" forever. A deployment had `sweepMinutes` set to 0; once it was restored, the first tick found 158 pending reports across 116 `done`/`dropped` tickets (the oldest had been sitting for a long time, the longest single report was over 7,000 characters) and pushed all of them in one followup — a second copy of work the person had already read and closed.

The report path is gone from the sweep altogether. It no longer collects reports, no longer pushes them for either status, and no longer counts them; a report reaches the main session through `dispatch_list`, where `«n` is the ticket's unread report count. An open ticket's reports are left exactly as they are — pending, unread, untouched — so the person-facing queue stays visible to whoever looks. Reports already sitting on a closed ticket have no reader left, so the pass clears them with a `markDelivered` (no push, no notice); that keeps `dispatch_list` from reporting unread entries nobody will ever read and leaves the text in the log. Reopening still works and is also silent now: a `done` ticket that receives mail after its close goes back to `open`, logged, without waking anyone. The only thing that may wake the owner session is a zombie ticket — when the zombie judgement finds nothing fresh, the pass returns `woke: false` and sends not one character. `quietSweep` therefore keeps only the accounting half: the same closed-ticket clear, no announcement even for a zombie, and no fingerprint recorded.

`dispatch_sweep` reports two separate counters, so the log line cannot be read as "this many messages went to the owner": `delivered` is entries handed to a live worker, `cleared` is report entries cleared from closed tickets. The manual tool goes through the same function and follows the same rule, and the `quietSweep` descriptions in the READMEs were rewritten to match. `src/zombie.ts` needed no change beyond a comment: it only considers `open`/`running`, and its fingerprint still avoids `updatedAt` because a sweep's own writes (steering a queued message, clearing a closed ticket) refresh that field.

Tests: an `open` ticket and a `done` ticket each holding one unread report — nothing is injected, the done one is cleared and the open one is still pending — plus a `dropped` ticket that must not wake the owner, a reopen that only changes status, a zombie that does wake the owner with one line and no report body, and a second sweep both in the same process and in a fresh one (no repeat clear, no repeat announcement, the clear is on disk). Measured on a copy of the live `tickets.jsonl` restored to its state just before the 18:55 sweep: the old code pushed 159 reports and 248,578 characters in one followup; the new code pushes none (0 characters) and clears 158, leaving the 1 open-ticket report pending.

## 1.2.0
