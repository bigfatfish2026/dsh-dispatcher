/**
 * 纯常量：配置默认值只在这里写一遍。
 *
 * `config.ts` 的 Schemastery 默认值、`cli.ts` 没读到 profile 配置时的兜底、
 * `readout.ts` 的兜底、`tickets/desk.ts` 的 `DESK_DEFAULTS`，都从这里取。
 * 这个文件不 import schemastery / cordis，也不 import 业务模块，所以 CLI 单独
 * 打包时不会把整个配置框架拖进去。
 *
 * 边界：这里只放**可被 cordis 配置覆盖**的默认值；协议常量（事件名、工具名、
 * status/phase、写类工具）在 `protocol.ts`，不许配置覆盖。
 */

/** 票日志默认位置；相对路径按 DSH_HOME 解析。 */
export const DEFAULT_STATE_FILE = 'dispatcher/tickets.jsonl'

/** 默认后端。当前仍保持 jsonl，切换由 profile 配置决定。 */
export const DEFAULT_STORE_BACKEND = 'jsonl'

/** `store.file` 默认空串 = 跟着 stateFile 换后缀（tickets.jsonl → tickets.db）。 */
export const DEFAULT_STORE_FILE = ''

/** 票面 brief 的默认列宽：一个汉字占两列，34 列 = 17 个汉字（小屏实测）。 */
export const BRIEF_MAX_COLUMNS = 34

/**
 * 一份 `dispatch_report` 正文最多多少字，默认 400；0 = 不限。
 *
 * 口径按 Unicode 码点（`Array.from(text).length`），跟 `publish.ts` 截 plan、
 * `revert.ts` 量 howto 是同一把尺子：中文一个字算 1，空白、标点、换行也各算 1，
 * emoji 这类代理对算 1。不按 `String.length`（那是 UTF-16 码元，emoji 会算 2），
 * 也不按字节（中文 3 字节，写 400 字会被判成 1200）。
 *
 * 只管工具写入：`desk.report` 落库那一层不拦，auto 报告（`desk.ts` 收工兜底把最后
 * 一段输出记成报告）不受这条约束，旧报告也不追溯。
 *
 * 400 的依据：报告是给主会话看的摘要，不是文档。本机历史长报告动辄两三万字
 * （`tests/reports-tool.test.ts` 里那份 25980 字的真报告），全塞进票里既没人读完，
 * 又把「一句话结论」埋掉；400 字够写「改了哪几个文件、验了什么、剩什么」三行加边界。
 * 真要留档的长证据落文件（一次性放 /tmp，要留的进仓库 plans/ 或 docs/），报告里写路径。
 */
export const REPORT_MAX_CHARS = 400

/** 巡检三档：waiting 12 分钟、blocked 60 分钟提醒一次；running 默认不催。 */
export const WAITING_MINUTES = 12
export const BLOCKED_MINUTES = 60
export const RUNNING_REMINDER_MINUTES = 0

/**
 * 探路窗口：planning 停留超过这么多分钟就降级。
 *
 * 取值依据 历史票实测（11-14 到 11-24 共 315 张降级票，planning → degraded 的间隔）：
 * 中位 125.5 秒、p90 129.4 秒，探路轮工具调用中位 27 次。2 分钟时 315/315 全被判超时，
 * 其中 297 张集中在 120-130 秒——都是刚过线那一下；3 分钟只剩 2 张，4-5 分钟不再多收。
 */
export const PROBE_TIMEOUT_MINUTES = 3
/**
 * 排队长短等的分界：超过这么多分钟就放掉原 worker，放行时新起一只。
 *
 * 取值依据 历史票实测：票自身耗时 P50 6.4 分钟、P90 16.7 分钟；
 * 5 分钟会把 59/68 的等待票一进队就判长等，短等保留上下文那条就废了。
 */
export const LONG_WAIT_MINUTES = 15
export const PROBE_TIMEOUT_MS = PROBE_TIMEOUT_MINUTES * 60_000

/** 名额：同时执行 / 冲突排队，两本账分开数。 */
export const MAX_EXEC = 8
export const MAX_QUEUED = 4

/** worker 消失的宽限：正常重启不该把票收掉。 */
export const FRESH_MINUTES = 2

/** 同会话同目标同目录在这个窗口内重复开票，回原票。 */
export const REPEAT_WINDOW_MINUTES = 10

/** 巡检周期与分类器超时（毫秒）。 */
export const SWEEP_MS = 10_000
export const CLASSIFY_TIMEOUT_MS = 8_000

/**
 * 报告聚合提醒的窗口（秒）：每这么多秒把「交完活、变 waiting、报告还没被主会话
 * 读过」的票攒成一条推出去；0 或负数 = 关掉。
 *
 * 120 秒是「两条巡检拍子之间人还没顾上看」的量级：比 10 秒的巡检慢一档，主会话
 * 不至于被每张票单独叫一次；又不至于一小时才发现有一批票在等人读。这个窗口复用
 * 巡检那把定时器（`desk.onPulse` 节流），不另起调度。
 */
export const REPORT_DIGEST_SECONDS = 120
/** 一条聚合提醒最多列几张票，超出的写「还有 N 张」：一句话别顶满整屏。 */
export const REPORT_DIGEST_MAX_LINES = 5
/** 聚合提醒里每张票那行摘要的列宽上限：一个汉字两列，只看一眼就够。 */
export const REPORT_DIGEST_SUMMARY_COLUMNS = 40

/**
 * 命令判定的短超时与默认模型。
 *
 * 这个判定只为一句话 yes/no，比选档更不该等：晚到 4 秒还没回话，按关键词表先
 * 派出去更划算。模型跟选档同一个 flash 档，不另开重模型的钱。
 */
export const COMMAND_HINT_TIMEOUT_MS = 4_000
export const COMMAND_HINT_MODEL = 'deepseek/deepseek-flash'
export const COMMAND_HINT_EFFORT = 'off'

/**
 * 命令判定的第三层：本机 decision 桥（方案 backlog-bl-mwiwuevq-176f 的 D2）。
 *
 * 只在模型判不出结论时问一次；超时上限 2000ms（方案 §1 写死），晚到就按关键词表
 * 先派。模型、地址、置信度门槛都只在这里写一份，schema 默认值从这里取。
 */
export const GEMINI_DECISION_BASE_URL = 'http://127.0.0.1:3427'
export const GEMINI_DECISION_MODEL = 'gemini-decision-1'
export const GEMINI_DECISION_TIMEOUT_MS = 2_000
/** 判「要执行命令」的概率到这条线才替代词表；低于它仍走关键词兜底。 */
export const GEMINI_DECISION_MIN_CONFIDENCE = 0.85

/** 撤回审计：往回扫 3 天，两次审计最小间隔 1 小时。 */
export const REVERT_AUDIT_DAYS = 3
export const REVERT_AUDIT_MS = 60 * 60 * 1000

/**
 * 收工对账的「合理产物」白名单：明显不是业务产物的写入不算越界。
 *
 * 取值依据（票 t-mwn0xmdc-o8r8 翻票库实测）：历史上 152 张票带 `outOfScope`，
 * 一类是备份与临时产物（`backups/`、`/tmp`、`*.bak-时间戳`），另一类是构建产物
 * （`lib/`、`node_modules/`、`.git/` 内部文件）。这些路径不是任何人要保护的业务
 * 源码，报出来只会让每张票都补一句「这些我声明了」。
 *
 * 两种写法：
 * - 以 `/` 开头 = 绝对目录前缀（`/tmp/` 只匹配 /tmp 本身和它下面的东西，
 *   `/tmpfoo` 不匹配）；
 * - 不带 `/` = 任意层级的目录段（`backups/` 匹配 `/a/backups/x`，不匹配
 *   `/a/mybackups/x`），或者文件名（`.DS_Store`）；
 * - 带 `*` = 通配符：条目没有 `/` 时先比文件名（`*.bak` 匹配 `/a/x.yml.bak`），
 *   条目里有 `/` 时按整条路径比（星号打头的整路径条目，命中任意层级
 *   `.bak-t-<票号>/` 下的文件）。
 *
 * 条目按票库实测补过两轮：第一轮 786632a 补 `/tmp/`、`backups/`、`logs/`、`*.bak-*`
 * 这些（票 t-mwn0xmdc-o8r8、t-mwn2jrdm-b40e）；第二轮补的是 1015 条越界重放里
 * 今天仍误报的 28 条形态（docs/sweep-reconcile-misreport-2026-11-25.md §5）：
 * 单数 `backup/` 17 条、`.bak-t-<票号>/` 目录段 6 条、`.bak2` 2 条、不在 `logs/` 下的
 * `.log` 3 条。加宽的是「明显是备份/日志」的名字形态，业务源码仍不放过。
 *
 * 配置项 `outOfScopeAllow` 整体覆盖这张表，`outOfScopeAllowEnabled=false` 关掉
 * 这一层判定。
 */
export const DEFAULT_OUT_OF_SCOPE_ALLOW: readonly string[] = [
  // 备份与临时目录。
  '/tmp/',
  '/var/tmp/',
  'tmp/',
  'backups/',
  // 单数 backup/：~/memory/backup/、~/fatfish/backup/ 都是单数；
  // 不是 backups 的近邻通配，mybackup/ 不吃。
  'backup/',
  // 手工备份目录名带票号：plugins/dsh-memory/.bak-t-<票号>/。
  '*/.bak-t-*',
  // 日志与构建产物。
  'logs/',
  // 不在 logs/ 目录里的日志文件（queue_song.log 这类）：按文件名后缀认。
  '*.log',
  'node_modules/',
  '.git/',
  '__pycache__/',
  '.cache/',
  // 备份文件与编辑器残留。
  '*.bak',
  '*.bak.*',
  '*.bak-*',
  // 重复后缀：round.js.bak2（*.bak 要求正好收在 .bak，接不上数字）。
  '*.bak2',
  '*.orig',
  '*.orig.*',
  '*.orig-*',
  '*.rej',
  '*.rej.*',
  '*.v*bak',
  '*.swp',
  '*~',
  '.DS_Store',
]

/**
 * 判据拼装：`required.names` 的默认基线。
 *
 * 这些名字是「每档都该有」的干活底座：读、找、交活、喊人。命中它们不出能力
 * 标签，只参与缺项检查（缺了打 `crit_missing_required`）。名单只在这里写一遍，
 * config 的 schema 默认值从这里取。
 */
export const DEFAULT_CRITERIA_REQUIRED: readonly string[] = ['read', 'glob', 'grep', 'dispatch_report', 'send_message']

/**
 * 判据拼装：`silent` 的默认值。
 *
 * 有也不出标签：`dispatch_declare` / `dispatch_touch` 是票务动作，不归任何能力
 * 组；列出来只是让「未匹配工具」的 warn 不把它们算成配置漂移。
 */
export const DEFAULT_CRITERIA_SILENT: readonly string[] = ['dispatch_declare', 'dispatch_touch']
