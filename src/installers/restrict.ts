/**
 * 主会话白名单 + worker 反向名单的接线：谁在什么时机装、装完喊哪句。
 *
 * 名单本身与安装策略在 router.ts（bindRouter / RestrictInstaller）；这里只做
 * 「活表里已有的先补一遍、agent/created 再装、tools/change 重 sync、收台拆掉」。
 * 顺序有讲究：必须跑在所有 tools.register 之后。
 */
import type { Context } from '@deepseek-ai/cordis'
import { routerAllowList } from '../config'
import type { Config } from '../config'
import { isWorkerSession } from '../no-wait'
import { hasComposedPreset } from '../preset-face'
import { TOOL_NAMES } from '../protocol'
import { bindRouter, installPresetTrim } from '../router'
import type { RouterAgent, RouterBinding } from '../router'
import type { PromptFilterBinding } from '../prompt'

/** worker 无论配置怎么写都不该拿到的本包工具：开票、发话、读票、关票、挂起、列表、打点。 */
export const WORKER_FORBIDDEN_TOOLS = [
  TOOL_NAMES.open,
  TOOL_NAMES.send,
  TOOL_NAMES.read,
  TOOL_NAMES.close,
  TOOL_NAMES.block,
  TOOL_NAMES.list,
  TOOL_NAMES.progressNote,
]

export interface RestrictInstallerDeps {
  agents?: () => { list(): unknown[] } | undefined
  warn: (message: string) => void
  info: (message: string) => void
}

export function installRestrict(ctx: Context, config: Config, deps: RestrictInstallerDeps): void {
  if (!(config.routerRestrict || config.workerToolDeny || config.workerPromptPrune)) return
  const routerSeen = new WeakSet<object>()
  const bindings = new Set<RouterBinding>()
  const bound = new WeakMap<object, RouterBinding>()
  /** 有档会话身上的提示段裁剪：档定工具面，dispatcher 只剥对不上的说明段。 */
  const trims = new WeakMap<object, PromptFilterBinding | undefined>()
  let announced = false
  let workerAnnounced = false
  let tearingDown = false
  /**
   * 挂在长驻 agent.ctx 上的 effect disposer：agent 活得比插件久，插件卸载时
   * 不主动撤销这些 effect，旧插件闭包就被 agent 钉住（热载一次留一份）。
   */
  const releases = new Set<() => unknown>()
  const trackRelease = (disposer: unknown): void => {
    if (typeof disposer !== 'function') return
    const release = disposer as () => unknown
    if (tearingDown) {
      // 收台与注册撞车：直接撤掉，别把旧实例的新 hook 留在 agent 上。
      runRelease(release)
      return
    }
    releases.add(release)
  }
  const runRelease = (release: () => unknown): void => {
    try {
      const result = release()
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {})
      }
    } catch {
      // 宿主可能已经先一步撤销这个 effect；收台不能因此中断。
    }
  }
  const registry = {
    get(name: string): unknown {
      const tools = (ctx as { tools?: { get?: (name: string) => unknown } }).tools
      return tools?.get?.(name)
    },
    names(): readonly string[] {
      const tools = (ctx as {
        tools?: { schemas?: () => readonly { name: string }[]; getAll?: () => readonly { name: string }[] }
      }).tools
      try {
        // dsh-tools 0.3.0-rc.1 起 schemas 被删，公开读口只剩 getAll（不带 scope =
        // 全局视角）；少了这档，visibleSurface 拿到的全局名单恒为空，工具面算不出来。
        const listed = tools?.schemas?.() ?? tools?.getAll?.() ?? []
        return listed.map((schema) => schema.name)
      } catch (error) {
        deps.warn(
          `[dispatcher] registry.names() 读取失败，返回空表：${error instanceof Error ? error.message : String(error)}`,
        )
        return []
      }
    },
  }
  const options = {
    allow: routerAllowList(config),
    // deny 叠加、越减越少，跟 allow 不打架。拼在配置之后、不进默认值。
    deny: config.workerToolDeny ? [...new Set([...config.workerDenyTools, ...WORKER_FORBIDDEN_TOOLS])] : [],
    pruneWorkerPrompt: config.workerPromptPrune,
    escapeFile: config.routerEscapeFile,
    promptFamilies: config.promptSectionFamilies,
    promptLogEach: config.promptPruneLog,
    log: deps.warn,
    info: deps.info,
    registry,
  }
  const install = (agent: RouterAgent): void => {
    if (tearingDown) return
    // 会话自带档：工具面上限归那档的 toolset，dispatcher 的 allow / worker deny
    // 都不该再叠一层（叠上去只会取交集，把档里给的工具剪掉）。但提示段还得剥：
    // 段是全局注册的，档没给的工具有一段照样会被读到。没档的会话照旧走下面。
    if (hasComposedPreset(ctx, agent)) {
      // 幂等：热重载会给已存在的 agent 再走一遍，重挂等于同一段剪两次。
      if (trims.has(agent)) return
      const binding = installPresetTrim(agent, options)
      trims.set(agent, binding)
      trackRelease(
        agent.ctx.effect(() => () => binding?.dispose(), 'dsh-dispatcher.preset-prompt-release'),
      )
      return
    }
    const worker = isWorkerSession(agent.session.header.origin)
    if (worker ? !config.workerToolDeny && !config.workerPromptPrune : !config.routerRestrict) return
    let binding = bound.get(agent)
    if (binding === undefined) {
      if (routerSeen.has(agent)) return
      routerSeen.add(agent)
      binding = bindRouter(agent, options)
      bound.set(agent, binding)
      bindings.add(binding)
      const own = binding
      trackRelease(
        agent.ctx.effect(() => () => {
          own.dispose()
          bindings.delete(own)
        }, 'dsh-dispatcher.router-release'),
      )
    } else {
      binding.sync()
    }
    const outcome = binding.outcome()
    if (worker) {
      if ((outcome === 'denied' || outcome === 'updated') && !workerAnnounced) {
        workerAnnounced = true
        deps.info(`[dispatcher] worker subagents hide ${binding.installed().length} tool(s): ${binding.installed().join(', ')}`)
      }
      return
    }
    if ((outcome === 'installed' || outcome === 'updated') && !announced) {
      announced = true
      deps.info(
        `[dispatcher] router whitelist installed on the main session (${binding.installed().length}/${options.allow.length} tools registered)`,
      )
    }
  }
  for (const agent of deps.agents?.()?.list() ?? []) install(agent as RouterAgent)
  ctx.on('agent/created', ({ agent }) => {
    install(agent as never)
    return undefined
  })
  ctx.on('tools/change', () => {
    if (tearingDown) return undefined
    for (const binding of [...bindings]) binding.sync()
    return undefined
  })
  ctx.effect(() => () => {
    if (tearingDown) return
    tearingDown = true
    // 先撤掉长驻 agent 上由本实例挂的 effect，再收剩下的 binding（幂等）。
    for (const release of [...releases]) runRelease(release)
    releases.clear()
    for (const binding of [...bindings]) binding.dispose()
    bindings.clear()
  }, 'dsh-dispatcher.router-teardown')
}
