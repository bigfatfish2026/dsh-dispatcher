/**
 * 插件的接线层：把票台（`tickets/desk.ts`）接成模型能调的工具，再把白名单、
 * 提示词和等待守卫装到会话上。
 *
 * 这一层**不写票**。开票、关票、挂起、投递、补报告全在 desk 里，工具只做三件事：
 * 从 `exec` 认出调用方、把参数转过去、把回执收窄成该给模型看的几栏。所以
 * 「工具也能改 status」这种第二条写者从结构上不存在。
 *
 * 也没有第二条队列：`serialize` 就是这个文件里那条 `ticketQueue`，desk 拿着它跑。
 */
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import { Config, DEFAULT_HANDOFF_POLICY } from './config'
import type { Config as ConfigShape } from './config'
import { TOOL_NAMES } from './protocol'
import type { WorkerTicketTools } from './tickets/worker-tools'
import type { SweepDriver } from './tickets/sweep-driver'
import { installTools } from './installers/tools'
import { installDesk } from './installers/desk'
import { installStore } from './installers/store'
import { installRestrict } from './installers/restrict'
import { installPromptGuard } from './installers/prompt'
import { createMainSessionFilter } from './tickets/main-session'
import type { QqbotPrefsLike } from './tickets/main-session'
import { presetRegistryOf } from './preset-face'
import type { PresetRegistryLike } from './preset-face'

export const name = 'dsh-dispatcher'
export const inject = ['tools', 'agents']

/**
 * 本包版本，日志里报：`[dispatcher] loaded v2.3.0 tools=11`。
 *
 * 单一来源是包根的 `package.json`（构建不改写它）：`src/index.ts` 与产出的
 * `lib/index.js` 都只比包根深一层，`../package.json` 两种跑法（vitest 直跑源码、
 * 宿主加载产物）都指得到，不另立一份常量跟着发版手改。读不到就写 unknown——
 * 一行日志不许装配失败。
 */
const VERSION = ((): string => {
  try {
    const pkg = createRequire(import.meta.url)('../package.json') as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

// Re-export the schema so the loader can validate this plugin's config.
export { Config }

export { DEFAULT_HANDOFF_POLICY as HANDOFF_POLICY }

/**
 * worker 无论配置怎么写都不该拿到的本包工具：开票、发话、读票、关票、挂起、
 * 列表、以及绕过票直接推手机的打点。
 *
 * 子会话手上只留 `dispatch_report` 一个票工具，而且它只往队列里追加一行，碰不到
 * status。`dispatch_block` 也在这里：卡住该用报告说，不该自己把票标成挂起。
 *
 * 拼在 `workerDenyTools` 之后、不进 config 默认值：operator 改写
 * `workerDenyTools` 不该顺手把这几样放回 worker 手里。
 */
export { WORKER_FORBIDDEN_TOOLS } from './installers/restrict'

/**
 * 查票口子的对外形状：`ctx.inject(['dispatcher'])` 拿到的服务就是它。
 * 给 backlog 这类同进程消费者直接 import 用，不引 cordis 类型包。
 */
export { DISPATCHER_SERVICE } from './tickets/readout'
export type { DispatcherService, TicketLookup } from './tickets/readout'

/** 票事件队列的把手：测试等它排空，生产里没人用。 */
export const ticketEventQueue = new WeakMap<object, () => Promise<void>>()

/** 巡检驱动源的把手：测试点一下「再探一次」，生产里没人读。 */
export const sweepDriverSlot = new WeakMap<object, SweepDriver>()

/** `ctx.get` 拿不到就返回 undefined：票台少一个服务该是降级，不是崩溃。 */
function service<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof getter === 'function') {
    try {
      const found = getter.call(ctx, name)
      if (found !== undefined && found !== null) return found as T
    } catch {
      // 服务没就绪：往下走静态栏。
    }
  }
  const direct = (ctx as unknown as Record<string, unknown>)[name]
  return direct === undefined || direct === null ? undefined : (direct as T)
}

/**
 * 只认 `ctx.get` 的服务探测。
 *
 * `ctx.events` 是 Cordis 自己的事件总线，属性读会被它遮住；`events` 服务必须
 * 走 `ctx.get('events')` 才拿得到（见 dsh-events/plugin.js 的注释）。所以这里
 * 不吃 `service()` 的属性兜底。
 */
function probed<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof getter !== 'function') return undefined
  try {
    const found = getter.call(ctx, name)
    return found === undefined || found === null ? undefined : (found as T)
  } catch {
    return undefined
  }
}

export { intentPlanLines } from './tools-shared'

/**
 * 白名单：哪些日志除了 logger 还要往 stderr 抄一份。
 *
 * 为什么只放这几类：`ctx.logger` 在本机不落 journald（会话日志里两次独立核过），
 * 要能在 `journalctl` 里 grep 到，只能走 stderr。别的 warn / info（白名单重装、
 * worker deny、指派规矩注入……）量不小，再抄一份只会把 journal 灌满，所以它们
 * 只走 logger。
 *
 * - `[dispatcher] pruned `：提示段裁剪，因此静默了好几周。
 * - `[dispatcher] 分类器`：选档失败、「用默认档」和「输出被截断」这几句。分类器
 *   路由配错时票台每张票都悄悄回落 defaultPreset，不落后台就只剩「怎么全是 t1」
 *   能看（2026-11-24 t-mwur9rz5：classifyModel 指向没注册的 provider，埋了很久没人发现）。
 * - `[dispatcher] 命令判定`：同一类毛病在命令判定上的翻版——判定永远退回关键词表，
 *   守卫就按词表驳回要跑命令的档（2026-11-24 t-mwuus0y2）。前缀见
 *   `tickets/classify-command.ts` 的 `COMMAND_JUDGE_LOG`。
 * - `[dispatcher] globalToolNames` / `[dispatcher] registry.names()`：全局工具名单的
 *   读口抛错时，日志里就只剩「返回空表」这一句（2026-12-16 t-mxq6piwb-nuh9）；名单
 *   一空，工具面就算不出来，落不了台只能事后猜。两条分开写，别收成整个
 *   `[dispatcher]`：白名单重装、worker deny 这类每会话一次的行不值得再抄一份。
 * - `[dispatcher] 选档驳回` / `[dispatcher] 执行轮选档驳回`：档位守卫驳掉的开票轮
 *   与执行轮两行（rule0 档不存在或工具面读不出、rule1 不在 allowedPresets、
 *   rule2 要跑命令却没 bash）。驳回不建票、不派活，票面和事件里都看不到，日志
 *   不进 journal 就等于没发生（2026-12-18 t-mxsg6ix9）。只有真驳回才走这里，
 *   正常开票/派活不经过，不刷屏。
 * - `[dispatcher] loaded ` / `[dispatcher] disposed`：装载与卸载各一行，一次装配
 *   只写一次，不刷屏。2026-12-18 插件整个掉出装配树六小时，`dispatch_*` 全 unknown、
 *   提示词钩子也失效，journald 里连一句「它曾经在」都没有（加载失败不写 journald）；
 *   有了这两行，`journalctl --user -u dsh-qqbot | grep 'dispatcher] loaded'` 就能看出
 *   现在这一版到底在不在、装的是哪一版（t-mxsuz7zp-t55h）。
 *
 * 判据是文案前缀，不是调用点：调用点散在 router / installer 里，改前缀比传
 * 一个新参数进每一层便宜，而这些行本来就该被 grep。
 */
const STDERR_MARKERS: readonly string[] = [
  '[dispatcher] pruned ',
  '[dispatcher] 分类器',
  '[dispatcher] 命令判定',
  '[dispatcher] globalToolNames',
  '[dispatcher] registry.names()',
  '[dispatcher] 选档驳回',
  '[dispatcher] 执行轮选档驳回',
  '[dispatcher] loaded ',
  '[dispatcher] disposed',
]

/** 这条日志要不要同时写 stderr。 */
export function mirrorsToStderr(message: string): boolean {
  return STDERR_MARKERS.some((marker) => message.startsWith(marker))
}

/**
 * 记一条 `[dispatcher]` 日志：一律进 logger，白名单里的那几类再抄一份进 stderr。
 *
 * stderr 由 journald 收，所以 `journalctl --user -u dsh-qqbot | grep dispatcher`
 * 能看见；写不出去（桩进程、已关的管道）就当没写，日志不许影响装配。
 */
function say(logger: ((message: string) => void) | undefined, message: string): void {
  // 传进来的必须是已经 bind 过宿主的函数：宿主 logger 是 cordis `Logger` 的实例，
  // 它继承的 `info/warn/debug` 是 `function(...args){ return this()[type](...) }`，
  // 把方法摘下来裸调（`logger?.info(message)` 或 `const f = logger.info; f(msg)`）
  // 丢了 this 就抛 `TypeError: this is not a function`，apply() 当场中断，整条
  // dispatcher 没挂上，`dispatch_*` 全没。桩 logger 是普通箭头函数，丢不丢 this
  // 都一样，所以测试一直没抓到——所以调用点一律 `.bind(logger)`。
  if (typeof logger === 'function') logger(message)
  if (!mirrorsToStderr(message)) return
  try {
    process.stderr.write(`${message}\n`)
  } catch {
    // 写不出去就当没写：日志不许装配失败。
  }
}

export function apply(ctx: Context, config: ConfigShape): void {
  const logger = (ctx as unknown as { logger?: Record<string, ((message: string) => void) | undefined> }).logger
  const warn = (message: string): void => {
    say(typeof logger?.warn === 'function' ? logger.warn.bind(logger) : undefined, message)
  }
  const info = (message: string): void => {
    say(typeof logger?.info === 'function' ? logger.info.bind(logger) : undefined, message)
  }
  const debug = (message: string): void => {
    if (typeof logger?.debug === 'function') logger.debug.call(logger, message)
  }

  /**
   * 装载/卸载的两行：进 journald 的「它在不在」。
   *
   * 装载这行打在**所有安装器之前**：装配半路抛错时，journal 里留下的是
   * 「loaded 了、后面没有 disposed」这种能对上的痕迹，而不是一片空白——2026-12-18
   * 那次事故就是一片空白（见 STDERR_MARKERS 的说明）。工具数取 `TOOL_NAMES` 的
   * 条数：这张表是协议的一部分，跟真正注册下去的工具一一对应，不必等安装器返回。
   *
   * 卸载这行走 `ctx.effect`（cordis 的插件契约里没有 `dispose` 导出，注册即
   * effect），而且紧跟着装载那行注册：disposer 按注册倒序跑，它排在最后，
   * 「disposed」才是所有归零动作之后那一句。
   */
  info(`[dispatcher] loaded v${VERSION} tools=${Object.keys(TOOL_NAMES).length}`)
  ctx.effect(
    () => () => {
      info('[dispatcher] disposed')
    },
    'dsh-dispatcher.lifecycle',
  )

  /**
   * 巡检出口的闸：只有主会话收票台近况与唤醒。
   *
   * 判据是 `qqbot/prefs` 里 sessionId → 会话键的反查（群聊键是
   * `qqbot:<appId>:group:<peerId>`）；服务不在（非 qqbot 部署、热重载空档）就按
   * 主会话放行，只有 header 明说子会话、或键明说群聊才拦。跳过由闸自己记 debug。
   */
  const mainSession = createMainSessionFilter({
    prefs: () => probed<QqbotPrefsLike>(ctx, 'qqbot/prefs'),
    debug,
  })

  /**
   * 档位注册表（`agentPresets`）的取法：没注入这个服务的 ctx 一律当「没装档」。
   *
   * 不走 `service()`：它的属性兜底 `/ctx[name]` 在没 inject 该服务时会抛
   * `cannot get property "agentPresets" without inject`；入口的 `inject` 只有
   * `['tools', 'agents']`，headless 这类没装 `dsh-agent-preset-registry` 的
   * profile 上每条 `dispatch_open` 都炸成这一句（实测 `dsh --profile headless`
   * 开票直接报错）。`presetRegistryOf` 只认 `ctx.get`，取不到就是 undefined，
   * 正好是「没挂档」要的语义，也跟 `routerPreset` 那边的取法同一套。
   */
  const presetsOf = (): PresetRegistryLike | undefined =>
    presetRegistryOf(ctx as unknown as { get?: (name: string) => unknown })

  const { log, serialize } = installStore(ctx, config, {
    warn,
    info,
    service,
    setQueue: (drain) => ticketEventQueue.set(ctx as object, drain),
  })

  // 工具段的兜底注册要在 agent/created 里用到，先留空，等工具安装器返回再填。
  let workerTicketTools: WorkerTicketTools | undefined
  const { desk, sweepFacts, agentsOf } = installDesk(ctx, config, {
    log,
    serialize,
    service,
    probed,
    warn,
    info,
    mainSession,
    getWorkerTools: () => workerTicketTools,
    setSweepDriver: (driver) => sweepDriverSlot.set(ctx as unknown as object, driver),
  })

  // ── 提示词注入：交接规矩、巡检事实、等待守卫 ────────────────────
  installPromptGuard(ctx, config, { sweepFacts, info, mainSession, agents: agentsOf })

  // ── 十一个工具：router 六个 + worker 三件 + 账本 + 打点 ─────────
  workerTicketTools = installTools(ctx, { config, desk, sweepFacts, warn })

  // ── 主会话白名单 + worker 反向名单 ──────────────────────────────
  // 顺序有讲究：这一段必须跑在所有 `ctx.tools.register` 之后。
  installRestrict(ctx, config, { agents: agentsOf, warn, info })
}
