import { describe, expect, it } from 'vitest'
import {
  buildNeedsCommandInput,
  buildNeedsCommandSystem,
  classifyNeedsCommand,
  STRONG_COMMAND_SIGNALS,
} from '../src/tickets/classify-command'
import { parseModelRoute } from '../src/tickets/classify'
import { DEFAULT_COMMAND_KEYWORDS } from '../src/tickets/preset-guard'
import {
  COMMAND_HINT_EFFORT,
  COMMAND_HINT_MODEL,
  GEMINI_DECISION_BASE_URL,
  GEMINI_DECISION_MIN_CONFIDENCE,
  GEMINI_DECISION_MODEL,
  GEMINI_DECISION_TIMEOUT_MS,
} from '../src/defaults'
import { Config } from '../src/config'
import { geminiDecisionCfgOf } from '../src/tickets/gemini-decision'

/**
 * 宿主注册过的 provider id，抄自 profile 的 cordis.patch.yml `llm-pi-ai.config.providers`
 * （hunyuan / ollama / magpie / magpie-grp / magpie-responses / magpie-anthropic）。
 * profile 加 provider 时这里跟着加：默认路由写错 provider 不致命（退回词表），但每次都
 * 白花 3ms 再落一句失败日志，跟 2026-11-25 这次一模一样。
 */
const KNOWN_PROVIDERS = [
  'hunyuan',
  'ollama',
  'magpie',
  'magpie-grp',
  'magpie-responses',
  'magpie-anthropic',
]

const BASE = {
  goal: '翻一遍仓库的历史，看看半年前那次改动',
  brief: '查仓库历史',
  dir: '/srv/app',
}

interface Recorded {
  config?: Record<string, unknown>
  options?: Record<string, unknown>
  calls?: number
}

function fakeLlm(
  chunks: Array<{ type: string; text?: string; reason?: Record<string, unknown> }>,
  record: Recorded = {},
) {
  return {
    async prepareCall(config: Record<string, unknown>) {
      record.calls = (record.calls ?? 0) + 1
      record.config = config
      return {
        config: { temperature: 0 },
        async *stream(options: Record<string, unknown>) {
          record.options = options
          for (const chunk of chunks) yield chunk
        },
      }
    },
  }
}

function judge(overrides: Partial<Parameters<typeof classifyNeedsCommand>[1]> = {}, warns: string[] = []) {
  return classifyNeedsCommand(BASE, {
    llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: yes' }]),
    model: COMMAND_HINT_MODEL,
    effort: COMMAND_HINT_EFFORT,
    timeoutMs: 50,
    keywords: DEFAULT_COMMAND_KEYWORDS,
    warn: (message) => warns.push(message),
    ...overrides,
  })
}

describe('命令判定的 prompt 与输入', () => {
  it('system 只问一件事，点名 bash/脚本/git/测试/解压/查日志，只许回一行', () => {
    const system = buildNeedsCommandSystem()
    expect(system).toContain('需不需要真的运行程序')
    expect(system).toContain('bash 或脚本')
    expect(system).toContain('git 命令')
    expect(system).toContain('跑测试')
    expect(system).toContain('解压')
    expect(system).toContain('日志')
    expect(system).toContain('只输出一行：NEEDS_COMMAND: yes 或 NEEDS_COMMAND: no')
  })

  it('输入是目标 + 摘要 + 工作目录，不带档位表', () => {
    const text = buildNeedsCommandInput(BASE)
    expect(text).toContain(`目标：${BASE.goal}`)
    expect(text).toContain(`摘要：${BASE.brief}`)
    expect(text).toContain(`工作目录：${BASE.dir}`)
    expect(buildNeedsCommandInput({ ...BASE, dir: undefined })).not.toContain('工作目录')
  })

  it('强信号词只收显式声明，不收日志/grep 这类宽词', () => {
    expect(STRONG_COMMAND_SIGNALS).toContain('需要执行命令')
    expect(STRONG_COMMAND_SIGNALS).not.toContain('日志')
    expect(STRONG_COMMAND_SIGNALS).not.toContain('grep')
  })
})

describe('decision 默认配置（2026-11-25 t-mwvek2ds）', () => {
  // decision 是第二层不是兜底，默认开着；地址换成 magpie 网关，模型名和 2000ms 超时不动。
  it('Config.geminiDecision 默认 enabled=true、baseUrl 走 3425、模型/超时/门槛不变', () => {
    // Schema<Config> 的调用签名不收 {}，这里只取默认值，形状断言在下一行。
    const raw = (Config as unknown as (input: unknown) => {
      geminiDecision: { enabled: boolean; baseUrl: string; model: string; timeoutMs: number; minConfidence: number }
    })({})
    expect(raw.geminiDecision).toMatchObject({
      enabled: true,
      baseUrl: GEMINI_DECISION_BASE_URL,
      model: GEMINI_DECISION_MODEL,
      timeoutMs: GEMINI_DECISION_TIMEOUT_MS,
      minConfidence: GEMINI_DECISION_MIN_CONFIDENCE,
    })
    expect(GEMINI_DECISION_BASE_URL).toBe('http://127.0.0.1:3425')
    expect(raw.geminiDecision.model).toBe('gemini-decision-1')
    expect(raw.geminiDecision.timeoutMs).toBe(2000)
    expect(raw.geminiDecision.minConfidence).toBe(0.85)
  })

  it('归一化：只认严格 true，越界夹边界，去掉尾部斜杠', () => {
    expect(geminiDecisionCfgOf({ enabled: 'true' }).enabled).toBe(false)
    expect(geminiDecisionCfgOf({ enabled: true, timeoutMs: 10 }).timeoutMs).toBe(200)
    expect(geminiDecisionCfgOf({ baseUrl: 'http://127.0.0.1:3425/' }).baseUrl).toBe('http://127.0.0.1:3425')
  })
})

describe('默认命令判定路由', () => {
  // 2026-11-25：默认值写成 `deepseek/deepseek-flash`，斜杠前那段被当成 provider，
  // 宿主没注册 deepseek → 每次 3ms 就 no adapter registered，静默退回词表。这条钉住它。
  it('默认路由的 provider 是宿主注册过的 provider id，不是网关的 model 前缀', () => {
    const route = parseModelRoute(COMMAND_HINT_MODEL)
    expect(KNOWN_PROVIDERS).toContain(route.provider)
    // 模型名里可以带斜杠：`group/ds` 是路由组名，整段是 model，provider 是前面的 magpie。
    expect(route.model).not.toBe('')
  })

  it('默认 effort 是这条路由声明里能接受的最低档 low', () => {
    // group/ds 那条 reasoningEfforts 只有 low/high/max（profile 里 magpie 段 group/ds 那条），
    // 没有 off：dsh-llm 按声明校验，effort=off 抛 UNSUPPORTED_REASONING_EFFORT。
    expect(COMMAND_HINT_EFFORT).toBe('low')
  })
})

describe('classifyNeedsCommand：模型给结论', () => {
  it('yes → needsCommand=true，来源 llm，模型/effort 传对，不设输出上限', async () => {
    const record: Recorded = {}
    const verdict = await judge({ llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: yes' }], record) })
    expect(verdict).toEqual({ needsCommand: true, source: 'llm' })
    expect(record.config).toMatchObject({
      provider: parseModelRoute(COMMAND_HINT_MODEL).provider,
      model: parseModelRoute(COMMAND_HINT_MODEL).model,
      reasoningEffort: COMMAND_HINT_EFFORT,
    })
    // 缺省不写 maxTokens：上限交给上游（早先写死 20 被思考 token 吃满，一行都没吐）。
    expect(record.config).not.toHaveProperty('maxTokens')
    expect(record.options?.system).toContain('NEEDS_COMMAND')
  })

  it('显式给了 maxOutputTokens 就照传', async () => {
    const record: Recorded = {}
    await judge({
      llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: yes' }], record),
      maxOutputTokens: 64,
    })
    expect(record.config).toMatchObject({ maxTokens: 64 })
  })

  it('no（任务书里没有命令类词）→ needsCommand=false', async () => {
    const verdict = await judge({ llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: no' }]) })
    expect(verdict).toEqual({ needsCommand: false, source: 'llm' })
  })

  it('成功也给一行「完成」日志：判定没跑过不能靠日志条数猜', async () => {
    const warns: string[] = []
    await judge({ llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: no' }]) }, warns)
    const line = warns.find((message) => message.startsWith('[dispatcher] 命令判定完成'))
    expect(line).toBeDefined()
    expect(line).toContain('needsCommand=no')
    expect(line).toContain('source=llm')
  })

  it('分片到达也拼得起来，大小写和全角冒号都认', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: 'NEEDS_' },
      { type: 'text-delta', text: 'COMMAND：YES' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect((await judge({ llm: () => llm })).needsCommand).toBe(true)
  })

  it('模型判 no、任务书里出现 git → 以任务书为准（强信号优先）', async () => {
    const verdict = await classifyNeedsCommand(
      { goal: '用 git 看看这仓库改了什么', brief: '查仓库' },
      {
        llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: no' }]),
        model: COMMAND_HINT_MODEL,
        effort: COMMAND_HINT_EFFORT,
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
      },
    )
    expect(verdict).toEqual({ needsCommand: true, source: 'keyword', matchedKeyword: 'git' })
  })

  it('decision 给出高置信结论：一次大模型都不调（层序在桥之前）', async () => {
    const record: Recorded = {}
    const asks: string[] = []
    const verdict = await judge({
      llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: no' }], record),
      decide: {
        enabled: true,
        cfg: { enabled: true, baseUrl: 'http://127.0.0.1:3425', model: 'gemini-decision-1', timeoutMs: 2000, minConfidence: 0.85 },
        async ask() {
          asks.push('ask')
          return { ok: true, choice: 'yes', confidence: 0.91, probabilities: { yes: 0.91, no: 0.09 }, ms: 3 }
        },
      },
    })
    expect(verdict).toEqual({ needsCommand: true, source: 'gemini' })
    expect(asks).toHaveLength(1)
    expect(record.calls).toBeUndefined()
  })

  it('任务书写明「需要执行命令」：直接 yes，一次调用都不花', async () => {
    const record: Recorded = {}
    const verdict = await classifyNeedsCommand(
      { goal: '这活需要执行命令：跑 npm test', brief: '跑测试' },
      {
        llm: () => fakeLlm([{ type: 'text-delta', text: 'NEEDS_COMMAND: no' }], record),
        model: COMMAND_HINT_MODEL,
        effort: COMMAND_HINT_EFFORT,
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
      },
    )
    expect(verdict).toEqual({ needsCommand: true, source: 'strong', matchedKeyword: '需要执行命令' })
    expect(record.calls).toBeUndefined()
  })
})

describe('classifyNeedsCommand：失败退回关键词表', () => {
  it('回答里没有 NEEDS_COMMAND 行 → 退回词表，warn 一行', async () => {
    const warns: string[] = []
    const verdict = await judge(
      { llm: () => fakeLlm([{ type: 'text-delta', text: '我觉得不用吧' }]) },
      warns,
    )
    expect(verdict.source).toBe('keyword')
    expect(warns.join('\n')).toContain('命令判定失败')
    expect(warns.join('\n')).toContain('退回关键词表')
  })

  it('词表命中（grep 日志）→ yes，带上命中词', async () => {
    const verdict = await classifyNeedsCommand(
      { goal: 'grep 一下会话里的报错', brief: '查报错' },
      {
        llm: () => fakeLlm([{ type: 'text-delta', text: '我没有格式' }]),
        model: COMMAND_HINT_MODEL,
        effort: COMMAND_HINT_EFFORT,
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
      },
    )
    expect(verdict.needsCommand).toBe(true)
    expect(verdict.matchedKeyword).toBe('grep')
  })

  it('词表也不命中（读 README）→ no，不误伤', async () => {
    const verdict = await classifyNeedsCommand(
      { goal: '读一下 README，写三句摘要', brief: '写摘要' },
      {
        llm: () => fakeLlm([{ type: 'text-delta', text: '没有这行' }]),
        model: COMMAND_HINT_MODEL,
        effort: COMMAND_HINT_EFFORT,
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
      },
    )
    expect(verdict).toEqual({ needsCommand: false, source: 'keyword' })
  })

  it('llm 服务不在 → 退回词表，不抛', async () => {
    const warns: string[] = []
    const verdict = await judge({ llm: () => undefined }, warns)
    expect(verdict).toEqual({ needsCommand: false, source: 'keyword' })
    expect(warns.join('\n')).toContain('llm 服务不可用')
  })

  it('prepareCall 报错 → 退回词表，warn 里不带任务书原文', async () => {
    const warns: string[] = []
    const llm = {
      async prepareCall() {
        throw new Error('路由不存在')
      },
    }
    const verdict = await classifyNeedsCommand(
      { goal: '机密目标：读这个文件', brief: '机密摘要' },
      {
        llm: () => llm as never,
        model: COMMAND_HINT_MODEL,
        effort: COMMAND_HINT_EFFORT,
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
        warn: (message) => warns.push(message),
      },
    )
    expect(verdict).toEqual({ needsCommand: false, source: 'keyword' })
    expect(warns.join('\n')).toContain('路由不存在')
    expect(warns.join('\n')).not.toContain('机密目标')
    expect(warns.join('\n')).not.toContain('机密摘要')
  })

  it('模型回 finish/error → 退回词表', async () => {
    const llm = fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: '额度用完了' } } }])
    const warns: string[] = []
    const verdict = await judge({ llm: () => llm }, warns)
    expect(warns.join('\n')).toContain('额度用完了')
    expect(verdict.source).toBe('keyword')
  })

  it('超时就 abort 并退回词表，不拖住开票', async () => {
    let signal: AbortSignal | undefined
    const llm = {
      async prepareCall(_config: Record<string, unknown>, passed?: AbortSignal) {
        signal = passed
        return {
          config: {},
          async *stream() {
            await new Promise<void>((resolve) => {
              passed?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
        }
      },
    }
    const warns: string[] = []
    const verdict = await judge({ llm: () => llm as never, timeoutMs: 20 }, warns)
    expect(signal?.aborted).toBe(true)
    expect(warns.join('\n')).toContain('DISPATCHER_CLASSIFY_TIMEOUT')
    expect(verdict.source).toBe('keyword')
  })

  it('输出被 max-tokens 截断且没有 NEEDS_COMMAND 行 → warn 出截断，再退回词表', async () => {
    const warns: string[] = []
    const llm = fakeLlm([{ type: 'finish', reason: { kind: 'max-tokens' } }])
    const verdict = await judge({ llm: () => llm }, warns)
    expect(verdict.source).toBe('keyword')
    expect(warns.join('\n')).toContain('[dispatcher] 命令判定输出被截断')
    expect(warns.join('\n')).toContain('未设上限')
    // 失败那一行也要统一到同一个前缀，才能被 STDERR_MARKERS 捞到。
    expect(warns.join('\n')).toContain('[dispatcher] 命令判定失败')
  })

  it('给了上限再被截断：warn 里写清上限值', async () => {
    const warns: string[] = []
    const llm = fakeLlm([{ type: 'finish', reason: { kind: 'max-tokens' } }])
    await judge({ llm: () => llm, maxOutputTokens: 64 }, warns)
    expect(warns.join('\n')).toContain('上限 64')
  })
})
