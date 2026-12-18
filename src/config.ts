import { homedir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  BLOCKED_MINUTES,
  BRIEF_MAX_COLUMNS,
  CLASSIFY_TIMEOUT_MS,
  COMMAND_HINT_EFFORT,
  COMMAND_HINT_MODEL,
  COMMAND_HINT_TIMEOUT_MS,
  GEMINI_DECISION_BASE_URL,
  GEMINI_DECISION_MIN_CONFIDENCE,
  GEMINI_DECISION_MODEL,
  GEMINI_DECISION_TIMEOUT_MS,
  DEFAULT_CRITERIA_REQUIRED,
  DEFAULT_CRITERIA_SILENT,
  DEFAULT_STATE_FILE,
  DEFAULT_STORE_BACKEND,
  DEFAULT_OUT_OF_SCOPE_ALLOW,
  DEFAULT_STORE_FILE,
  DEFAULT_PG_BATCH_SIZE,
  DEFAULT_PG_DATABASE,
  DEFAULT_PG_HOST,
  DEFAULT_PG_PASSWORD_FILE,
  DEFAULT_PG_PASSWORD_KEY,
  DEFAULT_PG_PORT,
  DEFAULT_PG_SCHEMA,
  DEFAULT_PG_SYNC_MS,
  DEFAULT_PG_USER,
  FRESH_MINUTES,
  MAX_EXEC,
  MAX_QUEUED,
  ORPHAN_BLOCK_MINUTES,
  REPEAT_WINDOW_MINUTES,
  REPORT_DIGEST_SECONDS,
  REPORT_MAX_CHARS,
  RUNNING_REMINDER_MINUTES,
  SWEEP_MS,
  WAITING_MINUTES,
} from './defaults'
import { DEFAULT_COMMAND_KEYWORDS } from './tickets/preset-guard'
import type { CriteriaConfig } from './tickets/preset-catalog'
import type { PromptSectionFamily } from './prompt'
import { TOOL_NAMES } from './protocol'
import type { TicketBackendName } from './store/backend'
import type { PgMirrorConfig } from './store/pg'

// Tunable configuration must be a Schemastery Schema, never a plain object:
// the harness validates it at load time and fails loud on invalid values, and
// every key can be changed from cordis.yml without editing code (guide §3.6).
/**
 * Global tool names a main session keeps when the router whitelist is on.
 *
 * Names must match the registered global tool exactly: `tools.restrict` throws
 * on an unknown name, so the plugin checks this list against the registry when
 * it installs the filter and drops (with a warning) anything it cannot find.
 *
 * 此前主会话不再自己 spawn 子会话：`dispatch_open` 一步就把档、子会话、
 * 票都办了，所以 `subagent` / `subagent_fork` 从这里摘掉。票面七个名字（六个
 * 票工具 + 动作账本），报告正文走 dispatch_read，打点归子会话（progress_note
 * 不在任何名单里）。
 */
export const DEFAULT_ROUTER_TOOLS: readonly string[] = [
  TOOL_NAMES.open,
  TOOL_NAMES.send,
  TOOL_NAMES.read,
  TOOL_NAMES.close,
  TOOL_NAMES.block,
  TOOL_NAMES.list,
  // 动作账本：主会话自己动手时也要记，所以不在子会话专属里。
  TOOL_NAMES.logAction,
  // 会话之间传话、收队列、看谁还活着：这三样和票无关，留在主会话。
  'send_message',
  'list_agents',
  // Session bookkeeping.
  'todo_write',
  'present',
  'create_goal',
  'get_goal',
  'update_goal',
  // Memory, so the main session still remembers between turns.
  'memory_recall',
  'memory_entity',
  'memory_save',
  'memory_archive',
  'memory_merge',
  'memory_reflect',
  'chat_recall',
  // Talking to the person.
  'yuyu_face',
  'yuyu_face_list',
  // 使用方常发图，看不见就聊不动。纯只读，不写盘。
  'read_image',
  // Machine health, read-only.
  'host_status',
  'host_alerts',
  // 宿主注册的只读文件工具。grep 早先摘掉：输出体积不可控，一句没收住
  // 的搜索等于按整段日志付钱；要搜内容让子会话去搜，把结果压成几行带回来。
  'read',
  'glob',
]

/**
 * Tool names a worker subagent must not see.
 *
 * Background: the operator's rule is that only the main session
 * writes memory — a worker may `memory_recall`, never `memory_save` or anything
 * that rewrites what is remembered. `dsh-memory` enforces that at execute time
 * (its own guard, 0.3.3), so this list is a second layer of the same rule, not a
 * replacement for it.
 */
export const DEFAULT_WORKER_DENY_TOOLS: readonly string[] = [
  'memory_save',
  'memory_archive',
  'memory_merge',
  'memory_reflect',
  'memory_split',
  'memory_consolidate',
  'memory_sleep',
]

/**
 * Which tools each prompt section explains.
 *
 * Section names are not tool prefixes: `tool:bili-notify` also explains
 * `bili_mentions` / `bili_replies` / `bili_comment_reply`, `tool:jobs` explains
 * the `job_*` tools, and `tool:workflow` explains `subagent`. This table is
 * where that is written down, so the prune pass can judge a section by what it
 * is about instead of by how its name happens to be spelled. Sections not in
 * the table fall back to `tool:<group>` — the group itself plus `group_*` and
 * `*_group` — and `mcp:<server>` is always judged by its server namespace.
 *
 * `*` may sit anywhere in a pattern (`browser*`, `*_goal`, `*mcp_resource*`);
 * without one the name has to match whole. A pattern that matches nothing is
 * warned about at load, because a typo here fails quietly: the section simply
 * never goes.
 */
export const DEFAULT_PROMPT_SECTION_FAMILIES: readonly PromptSectionFamily[] = [
  { section: 'tool:bilibili', tools: ['bilibili*'] },
  {
    section: 'tool:bili-notify',
    tools: ['bili_notify*', 'bili_mentions', 'bili_replies', 'bili_comments', 'bili_comment_reply'],
  },
  { section: 'tool:browser', tools: ['browser*'] },
  { section: 'tool:bash', tools: ['bash'] },
  { section: 'tool:jobs', tools: ['job_*'] },
  { section: 'tool:web_search', tools: ['web_search'] },
  { section: 'tool:web_fetch', tools: ['web_fetch'] },
  { section: 'tool:goal', tools: ['*_goal', 'goal'] },
  { section: 'tool:workflow', tools: ['subagent', 'subagent_fork', 'workflow'] },
  { section: 'tool:session-query', tools: ['chat_*', 'session_*'] },
  { section: 'mcp-resource-servers', tools: ['*mcp_resource*'] },
]

/**
 * The hand-off rules appended to the main session's system prompt.
 *
 * It lives here, not in index.ts, because it is a config default: the whole
 * text is meant to be rewritten in cordis.yml without a rebuild, and the schema
 * default has to be the same string the operator gets when they say nothing.
 *
 * 早先的重写把开票和派活合成一步（没有「先 spawn 再记票」了），交活靠票台
 * 自动推摘要（子会话不再 send_message 喊人），终态票不收消息。
 */
export const DEFAULT_HANDOFF_POLICY = `【派活规矩 · dispatcher】主会话的活是及时回话，长活交给子会话。
下面任一条成立就 dispatch_open 派出去，别自己耗着：要等三十秒以上（编译、下载、批处理）、要跑好几轮才收（全量测试、多轮调研、翻资料比对）、使用方正等着而活一时半会儿完不了。
都不成立就自己干：改一两处、查一眼状态、只有我能拍板的。
dispatch_open 一步到位：它自己挑档、自己起子会话、自己记票，回执给票号。别自己 spawn 子会话——主会话手上已经没有那个工具了。
对子会话的称呼就是「子会话」。跟使用方说话时提到执行任务的子会话，一律写「子会话」，不许用「她」「它」「那只」「agent」这些第三人称；同时有多只在跑就写「几个子会话」。这是硬规则，不是建议。
票号写进任务里让子会话用 dispatch_report 交活；使用方中途追加的话用 dispatch_send 进票，别转述丢了。
交活是自动的：报告一到就会有一句摘要推过来，要看正文用 dispatch_read。
票成了 done 或 dropped 就是收工了，不许再拿 dispatch_send 往里塞话——要接着干就开新票。
子会话卡住会在报告里说清卡点，票挂在 waiting / blocked 上等你：决定下一步用 dispatch_block 挂起、dispatch_send 回话、dispatch_close 收工。
记忆只有主会话能写：子会话只许 memory_recall 查，memory_save / memory_archive / memory_merge / memory_split 一律不许调，发现该记的东西在 dispatch_report 里提一句，交回主会话落笔。`

/**
 * 一档 preset 的提示词条目。
 *
 * 两种写法都能用：只写档名（`- t1`）表示这档不追加；写成对象再给
 * `promptSuffix`。字符串写法是兼容形态，老配置不用改。
 */
export interface PresetPromptEntry {
  /** 档名，跟 preset 注册表里的 id 对齐（`t1` / `t5` …）。 */
  name: string
  /** 这档追加的提示词；空串 = 这档不追加。 */
  promptSuffix?: string
}

/** `presets` 配置项：字符串或对象，两种混着写。 */
export type PresetPromptConfig = string | PresetPromptEntry

export interface Config {
  /** Where the ticket log lives. One JSON object per line, append-only. */
  stateFile: string
  /**
   * Which storage backend serves the ticket log. Only the shape of the log is
   * fixed; this picks who reads and appends it.
   */
  store?: {
    /** 'jsonl' (default) | 'sqlite' (implemented) | 'redis' (placeholder). */
    backend?: TicketBackendName
    /**
     * sqlite 库文件；空串 = 跟着 `stateFile` 换后缀（tickets.jsonl →
     * tickets.db）。相对路径按 DSH_HOME 解析。jsonl 后端不看这一栏。
     */
    file?: string
    /**
     * 第二份写：sqlite 仍是事实源与读路径，pg 只异步镜像事件与投影。
     * 只对 sqlite 后端生效；`enabled` 不写等于关。
     */
    pg?: PgMirrorConfig
  }
  /**
   * 桌面快照文件：每次票变化后落一份只读 JSON，给桌宠这类不能每 2 秒 fork 一个
   * node 进程的消费者。空串 = 跟着日志走（同目录的 `tickets.snapshot.json`）。
   */
  snapshotFile: string
  /** 关掉快照文件（测试或不需要桌宠时用）。 */
  snapshotEnabled: boolean
  /** 快照里未结票之外再带最近多少张已结票；0 = 只带未结票。 */
  snapshotRecentClosed: number
  /**
   * 默认档。**没有代码默认值**：值由 profile 给（今天 `t1`），配置和档位注册表
   * 都不给就拒绝开票。空串 = 没配（schemastery 的 null 默认不落地，用空串表达
   * 「没配」比塞一个假档名诚实）。
   */
  defaultPreset: string
  /** `llm` = 问一次小模型选档；`static` = 直接用默认档，不花那一次调用。 */
  presetStrategy: 'llm' | 'static'
  /** 选档用的模型，写成 `provider/model`。 */
  classifyModel: string
  /** 选档的推理档 id；空串 = 路由默认。今天 `low`（group/ds 只声明 low/high/max，没有 off）。 */
  classifyEffort: string
  /** 选档最多等多久，毫秒。到点就回落默认档，不阻塞开票。 */
  classifyTimeoutMs: number
  /**
   * 「这活要不要真跑命令」的判定模型，写成 `provider/model`。一次一句话 yes/no，
   * 用 flash 档就够。调用失败/超时/解析不了时退回 `commandKeywords` 词表。
   */
  commandHintModel: string
  /** 命令判定的推理档 id；空串 = 路由默认。判一行 yes/no，给 off。 */
  commandHintEffort: string
  /** 命令判定最多等多久，毫秒。比选档更短：晚到就按词表先派。 */
  commandHintTimeoutMs: number
  /**
   * 命令判定的第二层：本机 decision 模型（方案 D2），走 magpie 网关的 /v1/systemone。
   * 默认开：强信号之后先问它，置信度过门槛就采信，模型那次调用省掉；低置信 / 超时 /
   * 报错才落到大模型。关掉时一次请求都不发，顺序退回「强信号 → 大模型 → 词表」。
   */
  geminiDecision: {
    enabled: boolean
    baseUrl: string
    model: string
    timeoutMs: number
    /** 判「要执行命令」的概率门槛；低于它仍走关键词表。 */
    minConfidence: number
  }
  /**
   * 允许档位镜像。选出来的档不在这里就驳回。空数组 = 不校验（给不想开这道
   * 门的人留的后路）；正常部署抄 profile 里 tool-subagent 的 allowedAgentPresets。
   */
  allowedPresets: string[]
  /**
   * 「要跑命令」的关键词兜底表。命中且档里没有命令工具 → 驳回。含否定的分句
   * 先剔掉（「不许跑命令」不算）。表可改，命中词会写进日志。
   */
  commandKeywords: string[]
  /** 选档一致性校验的总开关。默认开；关掉就回到早先的裸选。 */
  rejectOnMismatch: boolean
  /** 传给 `startActivation` 的 provider 名。 */
  provider: string
  /** 往任务的活里带一层子会话：1 = 子会话不能再派子会话。 */
  maxDepth: number
  /**
   * 同时干活的票上限：只数 `status === 'running'` 且 `phase !== 'queued'` 的票。
   * 名额拆成两个独立计数（另一个是 `maxQueued`），只数正在干的不算排队的。
   */
  maxExec: number
  /** 同时排队的票上限：只数 `phase === 'queued'` 的票（撞资源等放行）。 */
  maxQueued: number
  /**
   * 已废弃：名额拆成 `maxExec` / `maxQueued`。老配置只给这一个键仍能加载，
   * 计数按 `maxExec` 的默认值 8 处理，不再按这个值卡票。
   */
  maxOpen: number
  /**
   * Longest ticket brief, in character columns (a 汉字 is 2). What the little
   * screen's second line can hold; defaults to BRIEF_MAX_COLUMNS.
   */
  briefMaxColumns: number
  /**
   * 一份 `dispatch_report` 正文最多多少字，0 = 不限。按 Unicode 码点算（中文一字
   * 算 1，空白、标点、换行各算 1），默认 REPORT_MAX_CHARS。只卡工具写入，
   * auto 报告与旧报告不受影响。
   */
  reportMaxChars: number
  /**
   * 收工对账白名单开关。true（默认）：备份、临时文件、构建产物这类票外写入不算
   * 越界；false：退回老口径，只有声明的 writes 才算覆盖。
   */
  outOfScopeAllowEnabled: boolean
  /**
   * 收工对账白名单，写法见 `defaults.ts` 的 `DEFAULT_OUT_OF_SCOPE_ALLOW`：
   * `/tmp/` 是绝对目录前缀，`backups/` 是任意层级目录段，`*.bak` 是文件名通配。
   * 整表覆盖默认值，配成空数组等于一条也不放过。
   */
  outOfScopeAllow: string[]
  /**
   * 巡检间隔，毫秒。只看状态、只发信号，不改票。0 = 关巡检（既不起定时器也不订阅 tick）。
   * 非 0 时优先由 dsh-timer 的 `dispatcher.sweep.tick` 驱动，拿不到才回落到自己的定时器。
   */
  sweepMs: number
  /**
   * 已过时，改用 `sweepMs`。显式配置时它说了算：按 `sweepMinutes × 60000`
   * 折算成 `sweepMs`，装载时 warn 一句；0 = 关巡检。不配置就用 `sweepMs`。
   */
  sweepMinutes?: number
  /**
   * 报告聚合提醒的窗口，秒。每这么多秒把「交完活、变 waiting、报告还没被主会话
   * 读过」的票攒成一条 followup；0 或负数 = 关。复用巡检定时器，不另起一套调度。
   */
  reportDigestSeconds: number
  /** waiting 多久算「该催一下」，分钟。 */
  waitingMinutes: number
  /** blocked 多久算「人忘了」，分钟。 */
  blockedMinutes: number
  /** running 多久提醒一次；0 = 不提醒。 */
  runningReminderMinutes: number
  /** disposed 之后多久才认子会话真没了，挡正常重启的抖动。 */
  freshMinutes: number
  /**
   * 发布会话不在活表时，重派多少分钟后把票落成 blocked（交回主会话续派或关票）。
   * 0 = 关闭兜底，退回「一直重派」的旧行为。
   */
  orphanBlockMinutes: number
  /** 子会话一轮干完没交报告时，把最后一段输出自动记成报告。 */
  autoReport: boolean
  /** 一轮干完一条报告都没有时，推一句「缺报告」。 */
  noReportSignal: boolean
  /** 同一个人同一件事在这个窗口内再开票视为重复，分钟。 */
  repeatWindowMinutes: number
  /** Append the hand-off rules to the main session's system prompt. */
  handoffPolicy: boolean
  /** The hand-off rules themselves. Empty string turns the section off. */
  handoffPolicyText: string
  /**
   * 所有 worker 共用的提示词：每只子会话的系统提示词里都追加这一段。
   *
   * 跟 `handoffPolicyText` 不是一回事：那份只给主会话，这份只给 worker。空串
   * （或全空白）= 不追加，行为跟没这个配置完全一致。
   */
  workerPrompt: string
  /**
   * 每档 preset 各自追加的提示词。字符串 = 只写档名（这档不追加），对象 =
   * 档名 + `promptSuffix`；两种混着写。档名对不上注册表的那条静默不生效。
   */
  presets: PresetPromptConfig[]
  /**
   * 判据拼装：`labels` 把工具名 glob 换成能力标签，`required` / `silent` 划出
   * 不出标签的名字，`expectedPresets` 只当档数告警阈值。`labels` 没有默认名单，
   * 没配就只拼 promptSuffix 并 warn。
   */
  criteria: CriteriaConfig
  /** Refuse main-session tool calls that would sit and wait. */
  noWaitGuard: boolean
  /** Longest a single command may hold the main session, in milliseconds. */
  maxCommandMs: number
  /** Longest a job wait may hold the main session, in milliseconds. */
  maxWaitMs: number
  /** Install the router tool whitelist on every non-worker session. */
  routerRestrict: boolean
  /** An existing file here skips the whitelist; the emergency exit. */
  routerEscapeFile: string
  /** Global tool names the main session keeps. */
  routerTools: string[]
  /** Extra global tool names the main session keeps, appended to `routerTools`. */
  extraRouterTools: string[]
  /** Take the worker deny list out of every subagent's tool schema. */
  workerToolDeny: boolean
  /** Tool names a worker subagent does not see; write-side memory tools. */
  workerDenyTools: string[]
  /** Drop every tool-guidance prompt section from a worker subagent's prompt. */
  workerPromptPrune: boolean
  /** Section name → the tools that section explains; see {@link DEFAULT_PROMPT_SECTION_FAMILIES}. */
  promptSectionFamilies: PromptSectionFamily[]
  /** Say which sections the prune pass dropped, once per batch instead of every assembly. */
  promptPruneLog: boolean
  /** Script that pushes one line of text to the person on QQ. */
  notifyScript: string
  /** Hard cap on one push, in milliseconds. */
  notifyTimeoutMs: number
}

export const Config: Schema<Config> = Schema.object({
  stateFile: Schema.string()
    .default(DEFAULT_STATE_FILE)
    .description('Ticket log path, relative to the DSH home directory unless absolute.'),
  store: Schema.object({
    backend: Schema.union(['jsonl', 'redis', 'sqlite'] as const)
      .default(DEFAULT_STORE_BACKEND)
      .description(
        'Ticket log backend. jsonl is the default and stays the default; sqlite stores the same append-only events in a SQLite file (node:sqlite). redis is a name that fails loud until it exists. A backend must satisfy the contract at the top of src/store/backend.ts.',
      ),
    file: Schema.string()
      .default(DEFAULT_STORE_FILE)
      .description(
        'SQLite database file. Empty means "next to the log": tickets.jsonl becomes tickets.db in the same directory. Relative paths resolve against the DSH home. Ignored by the jsonl backend.',
      ),
    pg: Schema.object({
      enabled: Schema.boolean()
        .default(false)
        .description(
          'Second write: mirror ticket events and projections into PostgreSQL while sqlite stays the source of truth and the read path. Off by default; turning it on never changes what list/get return.',
        ),
      host: Schema.string().default(DEFAULT_PG_HOST).description('PostgreSQL host.'),
      port: Schema.natural().default(DEFAULT_PG_PORT).description('PostgreSQL port.'),
      database: Schema.string().default(DEFAULT_PG_DATABASE).description('PostgreSQL database name.'),
      user: Schema.string().default(DEFAULT_PG_USER).description('PostgreSQL user.'),
      schema: Schema.string()
        .default(DEFAULT_PG_SCHEMA)
        .description('Schema holding the mirror tables (tickets / events / meta). Plain identifier only.'),
      passwordFile: Schema.string()
        .default(DEFAULT_PG_PASSWORD_FILE)
        .description(
          'Credential file with KEY=VALUE lines; the password is read from passwordKey at startup and never logged. Relative paths resolve against the DSH home.',
        ),
      passwordKey: Schema.string()
        .default(DEFAULT_PG_PASSWORD_KEY)
        .description('Key inside passwordFile that holds the password.'),
      syncMs: Schema.natural()
        .min(100)
        .default(DEFAULT_PG_SYNC_MS)
        .description('How often the mirror catches up, in milliseconds. Writes also trigger a flush immediately.'),
      batchSize: Schema.natural()
        .min(1)
        .default(DEFAULT_PG_BATCH_SIZE)
        .description('Rows per mirror batch; keep it small enough that one transaction stays cheap.'),
    })
      .default({
        enabled: false,
        host: DEFAULT_PG_HOST,
        port: DEFAULT_PG_PORT,
        database: DEFAULT_PG_DATABASE,
        user: DEFAULT_PG_USER,
        schema: DEFAULT_PG_SCHEMA,
        passwordFile: DEFAULT_PG_PASSWORD_FILE,
        passwordKey: DEFAULT_PG_PASSWORD_KEY,
        syncMs: DEFAULT_PG_SYNC_MS,
        batchSize: DEFAULT_PG_BATCH_SIZE,
      })
      .description('PostgreSQL mirror settings; see store.pg. sqlite stays the read path while this is on.'),
  })
    .default({ backend: DEFAULT_STORE_BACKEND, file: DEFAULT_STORE_FILE })
    .description('Storage selection for the ticket log; see store.backend.'),
  snapshotFile: Schema.string()
    .default('')
    .description(
      'Read-only snapshot file for cross-process consumers (desk pet). Written atomically after every ticket commit. Empty means "next to the log": the log directory plus tickets.snapshot.json. Relative paths resolve against the DSH home.',
    ),
  snapshotEnabled: Schema.boolean()
    .default(true)
    .description('Write the read-only snapshot file after every ticket commit.'),
  snapshotRecentClosed: Schema.natural()
    .default(20)
    .description(
      'Closed tickets kept in the snapshot in addition to every open one. Counts in the snapshot are always computed over the whole log, so the "N open" figure stays exact.',
    ),
  // 没有代码默认值：档位名单在 profile 的 agent-preset-registry 里，这里只接一个名字。
  defaultPreset: Schema.string()
    .default('')
    .description(
      'Default preset id for new tickets, e.g. t1. It has no code default on purpose: the preset list lives in the profile (agent-preset-registry), so the operator names one here. An empty string means "not configured": the desk then falls back to the registry default, and if that is empty too dispatch_open refuses with 没有可用档位 instead of guessing.',
    ),
  presetStrategy: Schema.union(['llm', 'static'] as const)
    .default('llm')
    .description(
      'How a new ticket picks its preset. llm: ask a small model once, validated against the registry, falling back to defaultPreset on any failure. static: use defaultPreset directly and spend no call. When the main session itself carries a preset it wins over both.',
    ),
  classifyModel: Schema.string()
    .default('magpie/group/ds')
    .description(
      'Model used for preset classification, written provider/model. The provider name must be one the host configures; a wrong route is not fatal (the ticket still opens on defaultPreset) but it logs a warning every time.',
    ),
  classifyEffort: Schema.string()
    .default('low')
    .description(
      'Reasoning effort for the classification call. Empty means the model default. low is the right choice: the default route (group/ds) only declares low/high/max, so off would be rejected as UNSUPPORTED_REASONING_EFFORT, and the task is one short classification where low costs no visible time.',
    ),
  classifyTimeoutMs: Schema.natural()
    .default(CLASSIFY_TIMEOUT_MS)
    .description(
      'How long one classification may take, in milliseconds. On timeout the classifier is abandoned and the ticket opens on defaultPreset: a slow model must never block dispatch_open.',
    ),
  commandHintModel: Schema.string()
    .default(COMMAND_HINT_MODEL)
    .description(
      'Model for the one-line "does this ticket need to run commands?" judgement, written provider/model. A flash-tier model is enough: one sentence in, yes/no out. On any failure the keyword table (commandKeywords) decides instead.',
    ),
  commandHintEffort: Schema.string()
    .default(COMMAND_HINT_EFFORT)
    .description(
      'Reasoning effort for the command judgement. Empty means the model default. off/none is right: one yes/no line, thinking only adds latency.',
    ),
  commandHintTimeoutMs: Schema.natural()
    .default(COMMAND_HINT_TIMEOUT_MS)
    .description(
      'How long the command judgement may take, in milliseconds. Shorter than classifyTimeoutMs on purpose: a late answer is worth less than dispatching on the keyword table.',
    ),
  geminiDecision: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description(
        'Second layer of the command judgement: ask the local gemini-decision model right after the strong-signal check, before the llm judgement. On by default; while off no request is made and the order is strong signal -> llm -> keyword table.',
      ),
    baseUrl: Schema.string()
      .default(GEMINI_DECISION_BASE_URL)
      .description('magpie gateway host:port; the path /v1/systemone is fixed. The plugin never reads the API key.'),
    model: Schema.string()
      .default(GEMINI_DECISION_MODEL)
      .description('Model name forwarded to the gateway as is.'),
    timeoutMs: Schema.natural()
      .default(GEMINI_DECISION_TIMEOUT_MS)
      .description(
        'One request timeout, in milliseconds (plan cap: 2000). On timeout the answer is dropped and the llm judgement runs; never wait for the decision model.',
      ),
    minConfidence: Schema.number()
      .default(GEMINI_DECISION_MIN_CONFIDENCE)
      .description(
        'Confidence needed before a yes/no answer is taken as final. Below it the llm judgement runs, even when the decision model answered.',
      ),
  })
    .default({
      enabled: true,
      baseUrl: GEMINI_DECISION_BASE_URL,
      model: GEMINI_DECISION_MODEL,
      timeoutMs: GEMINI_DECISION_TIMEOUT_MS,
      minConfidence: GEMINI_DECISION_MIN_CONFIDENCE,
    })
    .description('Local gemini-decision model for the command judgement (plan D2), called through the magpie gateway.'),
  allowedPresets: Schema.array(Schema.string())
    .default([])
    .description(
      'Mirror of the presets this deployment may select, e.g. [t0, t1, ...]. A classification outside this list is rejected. Empty array disables the check; the real allowlist lives in tool-subagent.allowedAgentPresets, which this plugin cannot read, so it is copied here and checked against the registry at load.',
    ),
  commandKeywords: Schema.array(Schema.string())
    .default([...DEFAULT_COMMAND_KEYWORDS])
    .description(
      'Fallback keywords meaning "this ticket has to execute commands". A hit rejects a preset whose tool list has no command tool (bash/shell/run_command/...). Clauses containing 不许/不要/禁止/别/无需/不用 are ignored first. The matched word is logged so the table can be tuned.',
    ),
  rejectOnMismatch: Schema.boolean()
    .default(true)
    .description(
      'Master switch for the preset consistency guard. true: reject a ticket whose preset cannot do the work (missing bash while the task needs commands, or a preset outside allowedPresets). false: no check, no rejection — the pre-guard behaviour.',
    ),
  provider: Schema.string()
    .default('spawn')
    .description('Provider name passed to subagents.startActivation; spawn is the local subagent provider.'),
  maxDepth: Schema.natural()
    .default(2)
    .description('How deep a worker may itself delegate: 2 means a 子会话 cannot hand work to another 子会话.'),
  maxExec: Schema.natural()
    .default(MAX_EXEC)
    .description(
      'Maximum tickets actually executing at once: status running and phase not blocked. Queued (phase queued) tickets are counted separately by maxQueued.',
    ),
  maxQueued: Schema.natural()
    .default(MAX_QUEUED)
    .description(
      'Maximum tickets waiting in the conflict queue (phase queued). Counted separately from maxExec: only a full queue rejects a new ticket, never the sum of both.',
    ),
  maxOpen: Schema.natural()
    .default(MAX_EXEC)
    .description(
      'Deprecated: the quota is split into maxExec and maxQueued. Kept so older profiles still load; it no longer limits anything, execution falls back to the maxExec default of 8.',
    ),
  // 小屏第二行的宽度：一个汉字占两列，默认 34 列 = 17 个汉字（小屏实测）。
  outOfScopeAllowEnabled: Schema.boolean()
    .default(true)
    .description(
      'Whitelist for the closing out-of-scope check. true (default): backups, temp files and build output touched by a ticket are not reported as out-of-scope writes. false: the old rule, only declared writes cover anything.',
    ),
  outOfScopeAllow: Schema.array(Schema.string())
    .default([...DEFAULT_OUT_OF_SCOPE_ALLOW])
    .description(
      'Entries for that whitelist: a leading / is an absolute directory prefix (/tmp/ does not match /tmpfoo), a bare segment matches that directory at any depth (backups/ does not match mybackups/), * is a file-name wildcard (*.bak). Replaces the default table; an empty array turns the whitelist off without touching the switch.',
    ),
  briefMaxColumns: Schema.natural()
    .default(BRIEF_MAX_COLUMNS)
    .description(
      'Longest ticket brief, measured in character columns: a CJK character counts 2, a half-width one 1. The default (34) is 17 汉字, measured on a small screen. dispatch_open requires a brief and rejects a blank one.',
    ),
  reportMaxChars: Schema.natural()
    .default(REPORT_MAX_CHARS)
    .description(
      'Longest dispatch_report text, counted in Unicode code points: a 汉字 counts 1, and so do whitespace, punctuation and newlines (an emoji is 1). A longer report is rejected with a tool error before anything is written; the message says how many characters it had, how many over, and that long evidence belongs in a file (/tmp for one-off, plans/ or docs/ to keep). The default is 400. Only tool calls are checked: auto reports and reports already in the log are never re-judged. 0 disables the cap.',
    ),
  sweepMs: Schema.number()
    .min(500)
    .default(SWEEP_MS)
    .description(
      'Milliseconds between maintenance passes; default 10s, minimum 500ms. A pass only reads state and emits signals (waiting 12m, blocked 60m); it never writes a ticket. When dsh-timer is present the pass is driven by the dispatcher.sweep.tick event; otherwise this becomes the plugin\'s own interval. A beat is skipped when the previous pass is still queued, so a slow pass never stacks up. 0 disables maintenance entirely.',
    ),
  sweepMinutes: Schema.number()
    .min(0)
    .description(
      'Deprecated: use sweepMs. When set explicitly it wins (sweepMs = sweepMinutes × 60000) and the plugin logs a warning at load. 0 turns maintenance off. Leave it out to use sweepMs.',
    ),
  reportDigestSeconds: Schema.number()
    .default(REPORT_DIGEST_SECONDS)
    .description(
      'Seconds between aggregated report reminders. Every N seconds the tickets that handed off (status waiting) and whose reports the main session has not read yet are batched into ONE followup: up to 5 tickets by id + brief + one-line summary, the rest counted as "还有 N 张". No pending ticket means no message at all. The window rides the existing sweep timer, so it never adds a second scheduler. 0 or any negative number disables it.',
    ),
  waitingMinutes: Schema.natural()
    .default(WAITING_MINUTES)
    .description('A waiting ticket this old is reported once: the 子会话 stopped and nobody picked the work up.'),
  blockedMinutes: Schema.natural()
    .default(BLOCKED_MINUTES)
    .description('A blocked ticket this old is reported once: someone forgot to decide.'),
  runningReminderMinutes: Schema.natural()
    .default(RUNNING_REMINDER_MINUTES)
    .description('A running ticket is nudged this often; 0 (default) means never: a long job should not nag.'),
  freshMinutes: Schema.natural()
    .default(FRESH_MINUTES)
    .description(
      'A worker that disappears (agent/disposed) is only counted as gone after this many minutes without a ticket write: a normal restart must not end tickets.',
    ),
  orphanBlockMinutes: Schema.natural()
    .default(ORPHAN_BLOCK_MINUTES)
    .description(
      'When the publisher session is no longer in the live table, keep retrying the dispatch for this many minutes, then block the ticket (status=blocked, reason recorded) so the main session can resume it or close it. 0 disables the fallback: retry forever, as before.',
    ),
  autoReport: Schema.boolean()
    .default(true)
    .description(
      'When a round ends without a single dispatch_report, record the last assistant message as a report (source auto). The ticket still moves to waiting: an auto report is not a hand-off.',
    ),
  noReportSignal: Schema.boolean()
    .default(true)
    .description('When a round ends with no report at all and no last message, report that once.'),
  repeatWindowMinutes: Schema.natural()
    .default(REPEAT_WINDOW_MINUTES)
    .description(
      'Same session + same goal + same dir within this window (minutes) is treated as a duplicate open and returns the existing ticket instead of creating a second one.',
    ),
  handoffPolicy: Schema.boolean()
    .default(true)
    .description('Append the hand-off rules to the main session system prompt; subagent sessions are never touched.'),
  handoffPolicyText: Schema.string()
    .default(DEFAULT_HANDOFF_POLICY)
    .description(
      'The hand-off rules appended to the main session system prompt. Rewrite the whole block here to change the wording without touching code. An empty (or whitespace-only) string means the section is not injected at all.',
    ),
  workerPrompt: Schema.string()
    .default('')
    .description(
      'One block of text every worker subagent gets in its system prompt, appended after the ticket brief. Independent of handoffPolicyText (that one is the main session only). Empty or whitespace-only means nothing is appended.',
    ),
  presets: Schema.array(
    Schema.union([
      Schema.object({
        name: Schema.string()
          .required()
          .description('Preset id, matching the registry (t1, t5, ...).'),
        promptSuffix: Schema.string()
          .default('')
          .description('Extra text for this preset, appended after workerPrompt. Empty means this preset adds nothing.'),
      }),
      Schema.string().description('Preset id short form: this preset adds no text.'),
    ]),
  )
    .default([])
    .description(
      'Per-preset prompt text. Accepts "t1" (id only, adds nothing) or { name: t1, promptSuffix: "..." }; the two forms mix. A name the registry does not know is ignored. Order is workerPrompt first, this preset suffix second, one blank line between.',
    ),
  criteria: Schema.object({
    labels: Schema.array(
      Schema.object({
        label: Schema.string()
          .required()
          .description('Capability label printed in the preset criteria, e.g. 执行命令.'),
        match: Schema.array(Schema.string())
          .required()
          .description(
            'Tool-name globs for this label: * matches any run (empty included), whole-name anchored, case-sensitive.',
          ),
      }),
    )
      .default([])
      .description(
        'Tool name → capability label table. Array order is the output order. No default list on purpose: the only copy lives in the profile config. Empty means criteria carries only promptSuffix and logs crit_labels_missing.',
      ),
    required: Schema.object({
      names: Schema.array(Schema.string())
        .default([...DEFAULT_CRITERIA_REQUIRED])
        .description('Tools every preset should carry. They never produce a label; a missing one logs crit_missing_required.'),
      onMissing: Schema.union(['warn', 'ignore'] as const)
        .default('warn')
        .description(
          'warn (default) logs crit_missing_required; ignore silences it. Missing names still show up in the criteria snapshot.',
        ),
    })
      .default({ names: [...DEFAULT_CRITERIA_REQUIRED], onMissing: 'warn' })
      .description('Baseline tool names and what to do when one is missing.'),
    silent: Schema.array(Schema.string())
      .default([...DEFAULT_CRITERIA_SILENT])
      .description(
        'Tools that never produce a label and are not counted as unmatched (dispatch_declare / dispatch_touch by default).',
      ),
    expectedPresets: Schema.natural().description(
      'Alarm threshold only: when the loader scan finds fewer presets than this, log crit_presets_short. Omit to skip the check; empty slots are never invented.',
    ),
  })
    .default({
      labels: [],
      required: { names: [...DEFAULT_CRITERIA_REQUIRED], onMissing: 'warn' },
      silent: [...DEFAULT_CRITERIA_SILENT],
    })
    .description(
      'Criteria assembly: labels (tool-name globs → capability labels, array order = output order), required baseline names, silent names, and an optional preset-count alarm. The unique source of the tool→label mapping.',
    ),
  noWaitGuard: Schema.boolean()
    .default(true)
    .description(
      'Refuse main-session calls that would wait: sleep, a timeout over maxCommandMs, a job wait over maxWaitMs. Worker subagents are unaffected.',
    ),
  maxCommandMs: Schema.natural()
    .default(30000)
    .description('Longest a single command may hold the main session, in milliseconds.'),
  maxWaitMs: Schema.natural()
    .default(5000)
    .description('Longest a job wait may hold the main session, in milliseconds.'),
  routerRestrict: Schema.boolean()
    .default(true)
    .description(
      'Restrict the main session to the router tool whitelist. Worker subagents are unaffected. Keep routerEscapeFile handy: it is the way out if the whitelist hid something needed.',
    ),
  routerEscapeFile: Schema.string()
    .default(join(homedir(), '.dsh', 'no-restrict'))
    .description('While this file exists the whitelist is not installed, on any session. Touch it to fall back to the full tool surface.'),
  routerTools: Schema.array(Schema.string())
    .default([...DEFAULT_ROUTER_TOOLS])
    .description('Global tool names the main session keeps. Unknown names are dropped with a warning instead of failing the restrict call.'),
  extraRouterTools: Schema.array(Schema.string())
    .default([])
    .description(
      'Extra global tool names the main session keeps, appended after routerTools. This is where tools registered by other plugins belong; values are passed through as written and unknown names are dropped with a warning.',
    ),
  workerToolDeny: Schema.boolean()
    .default(true)
    .description(
      'Take workerDenyTools out of every worker subagent tool schema. Only the schema is trimmed: the real refusal is the memory plugin guard at execute time. Independent of routerRestrict, and the escape file still turns it off.',
    ),
  workerDenyTools: Schema.array(Schema.string())
    .default([...DEFAULT_WORKER_DENY_TOOLS])
    .description(
      'Tool names a worker subagent does not see: the write-side memory tools. memory_recall and the read-only lookup tools stay. Unknown names are dropped with a warning instead of failing the restrict call.',
    ),
  workerPromptPrune: Schema.boolean()
    .default(true)
    .description(
      'Drop every tool-guidance section (tool:*, mcp:*, mcp-resource-servers) from a worker subagent system prompt. A worker tool set comes from its preset, so a static section can never match it. Main sessions are untouched, and the escape file still turns it off.',
    ),
  promptSectionFamilies: Schema.array(
    Schema.object({
      section: Schema.string()
        .required()
        .description('Section name exactly as ctx.systemPrompt.section() registered it, e.g. tool:bili-notify.'),
      tools: Schema.array(Schema.string())
        .required()
        .description('Tools that section explains: exact names, or one * anywhere (browser*, *_goal, *mcp_resource*).'),
    }),
  )
    .default(DEFAULT_PROMPT_SECTION_FAMILIES.map((entry) => ({ section: entry.section, tools: [...entry.tools] })))
    .description(
      'Section name → the tools that section explains. A section the table does not name falls back to tool:<group> plus its group_* and *_group members; mcp:<server> is always judged by its own namespace. Replaces the default table, so a profile that writes it must list every row it wants; a row whose patterns match no registered tool at load is warned about.',
    ),
  promptPruneLog: Schema.boolean()
    .default(true)
    .description(
      'Log which tool sections the prune pass dropped: one line per pruned batch, aggregated by section name, and an assembly that prunes the same batch again stays quiet. A changed batch logs a new line; false logs only the first batch of a binding. The dispatcher logger does not reach journald, so the line also goes to stderr.',
    ),
  notifyScript: Schema.string()
    .default(process.env.DSH_NOTIFY_SCRIPT ?? '')
    .description('Script used by progress_note to push one line to the recipient on QQ; it owns the openid. Empty means pushes are disabled; set it explicitly or via DSH_NOTIFY_SCRIPT.'),
  notifyTimeoutMs: Schema.natural()
    .default(5000)
    .description('Hard cap on one progress push in milliseconds; the child is killed and the tool returns sent=false.'),
})

/**
 * The whitelist the router actually installs: `routerTools` followed by
 * `extraRouterTools`, order kept, duplicates dropped.
 *
 * Two keys, not one, because they answer different questions: `routerTools` is
 * this package's own table (tickets, memory, delegation), `extraRouterTools` is
 * whatever the operator's other plugins register.
 */
export function routerAllowList(config: Pick<Config, 'routerTools' | 'extraRouterTools'>): string[] {
  const allow: string[] = []
  for (const name of [...config.routerTools, ...config.extraRouterTools]) {
    if (!name || allow.includes(name)) continue
    allow.push(name)
  }
  return allow
}

/** 过时键的告警口径：整句写死，测试和文档都按这一句核。 */
export const LEGACY_SWEEP_WARNING = 'sweepMinutes 已过时，改用 sweepMs'

/**
 * 巡检间隔从哪儿来：显式配了 `sweepMinutes` 就按分钟折算（老 yml 里
 * `sweepMinutes: 0` 关定时器的写法还得照旧生效），否则用 `sweepMs`。
 */
export function resolveSweepMs(config: Pick<Config, 'sweepMs'> & { sweepMinutes?: number }): number {
  const legacy = config.sweepMinutes
  if (legacy === undefined || legacy === null) return config.sweepMs
  return Math.max(0, Math.round(legacy * 60_000))
}

/** 显式配了过时键就返回要 warn 的那一句，没配返回 undefined。 */
export function legacySweepWarning(config: { sweepMinutes?: number }): string | undefined {
  const legacy = config.sweepMinutes
  if (legacy === undefined || legacy === null) return undefined
  return `${LEGACY_SWEEP_WARNING}（按 sweepMinutes=${legacy} 折算，0 = 关定时器）`
}
