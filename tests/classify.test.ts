import { describe, expect, it } from 'vitest'
import {
  buildClassifyInput,
  buildClassifySystem,
  createLlmClassifier,
  parseChoice,
  parseModelRoute,
  parseNeedsCommand,
  TRUNCATED_RETRY_TOKENS,
} from '../src/tickets/classify'
import type { ClassifyChoice, ClassifyInput, PresetInfo } from '../src/tickets/publish'

const PRESETS: PresetInfo[] = [
  { id: 't1', name: '常规', description: '能写盘能跑命令' },
  { id: 't2', name: '只读', whenToUse: '只查不改' },
  { id: 't7', name: '出方案', description: '只查不写代码' },
]

const INPUT: ClassifyInput = {
  goal: '修掉登录页的闪退',
  brief: '登录页闪退',
  dir: '/srv/app',
  presets: PRESETS,
}

describe('parseModelRoute', () => {
  it('按第一个斜杠切 provider 和 model', () => {
    expect(parseModelRoute('deepseek-official/deepseek-flash')).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
  })

  it('模型名里带斜杠也留着', () => {
    expect(parseModelRoute('openrouter/vendor/model')).toEqual({ provider: 'openrouter', model: 'vendor/model' })
  })

  it('缺 provider、缺 model、整串空都直接抛', () => {
    expect(() => parseModelRoute('/only-model')).toThrow(/provider\/model/)
    expect(() => parseModelRoute('provider/')).toThrow(/provider\/model/)
    expect(() => parseModelRoute('   ')).toThrow(/provider\/model/)
  })
})

describe('prompt 拼装', () => {
  it('档位表原样带上 id、名字和说明，且不含硬编码档名', () => {
    const system = buildClassifySystem(PRESETS)
    expect(system).toContain('- t1（常规）：能写盘能跑命令')
    expect(system).toContain('- t2（只读）：只查不改')
  })

  it('硬判据在场：要命令就得给有命令工具的档，写命令类词算要命令', () => {
    const system = buildClassifySystem(PRESETS)
    expect(system).toContain('要命令的包括但不限于：跑 bash 或脚本、grep/find/sed/awk')
    expect(system).toContain('日志、会话记录、备份包不是普通文本文件')
    expect(system).toContain('要命令就不给描述里没有命令工具的小档')
    expect(system).toContain('拿不准时：要动手改盘或要跑命令的，写 yes 并给 t1')
  })

  it('出方案那条例外在规则里，且靠指代说话（不写死档名）', () => {
    const system = buildClassifySystem(PRESETS)
    expect(system).toContain('例外：活是「给方案、不写代码」')
    expect(system).toContain('那个）；它查证不用 bash 也能干完')
    // 规则段（档位表之后）不许出现具体档名：加档删档只动 profile。
    const rules = system.slice(system.indexOf('先判断一件事'))
    expect(rules).not.toMatch(/(?<![A-Za-z0-9_-])t[7-9](?![A-Za-z0-9_-])/)
  })

  it('贵模型档的规矩在场：明写 GPT/Claude 就给贵档，还要防小事往贵档送', () => {
    const system = buildClassifySystem(PRESETS)
    expect(system).toContain('贵模型档（描述里明写 GPT / Claude 的那两档）只接够量的活')
    expect(system).toContain('别往贵档送')
    expect(system).toContain('GPT 那档是审计和排故')
    expect(system).toContain('Claude 那档是出方案')
  })

  it('prompt 里的四档例子原样在场（grep 会话 / README / 记忆 / 放歌）', () => {
    const system = buildClassifySystem(PRESETS)
    expect(system).toContain('翻会话记录 grep 报错 → t1，yes')
    expect(system).toContain('读 README 总结要点 → t2，no')
    expect(system).toContain('查记忆里有没有记过某个决定 → t3，no')
    expect(system).toContain('放歌或开灯 → t5，no')
  })

  it('用户消息只有目标/摘要/目录，不掺档位表', () => {
    const text = buildClassifyInput(INPUT)
    expect(text).toContain('目标：修掉登录页的闪退')
    expect(text).toContain('摘要：登录页闪退')
    expect(text).toContain('工作目录：/srv/app')
    expect(text).not.toContain('t1')
  })

  it('没给目录就不写目录那一行', () => {
    expect(buildClassifyInput({ ...INPUT, dir: undefined })).not.toContain('工作目录')
  })
})

describe('parseChoice', () => {
  it('一行纯档名就够', () => {
    expect(parseChoice('t2', PRESETS)).toEqual({ preset: 't2' })
  })

  it('前后引号、前缀、句号都认，后面那截当理由', () => {
    expect(parseChoice('档位：t1。要改三个文件', PRESETS)).toEqual({ preset: 't1', why: '要改三个文件' })
  })

  it('整词匹配：t1 不命中 t10，也不命中 at1x', () => {
    expect(parseChoice('t10 最合适', PRESETS)).toBeUndefined()
    expect(parseChoice('at1x', PRESETS)).toBeUndefined()
  })

  it('同一行多个档名取最先出现的', () => {
    expect(parseChoice('t2，不对，还是 t1', PRESETS)?.preset).toBe('t2')
  })

  it('档名单独占一行，理由从下一行借', () => {
    expect(parseChoice('t1\n只读档改不了文件', PRESETS)).toEqual({ preset: 't1', why: '只读档改不了文件' })
  })

  it('理由太长就截到 120 字', () => {
    const choice = parseChoice(`t1 ${'很长'.repeat(100)}`, PRESETS)!
    expect(Array.from(choice.why ?? '').length).toBe(120)
  })

  it('没有合法档名返回 undefined', () => {
    expect(parseChoice('我觉得都行', PRESETS)).toBeUndefined()
    expect(parseChoice('', PRESETS)).toBeUndefined()
    expect(parseChoice('t1', [])).toBeUndefined()
  })
})

// 这四条是格式契约：不真调模型，只锁「模型按三行格式回话 → parseNeedsCommand 解析结果」。
// 真实模型输出由 classify prompt 的判据约束；这里保证解析层与 prompt 例子一致。
describe('classify 判档例子与 NEEDS_COMMAND 格式契约', () => {
  it('翻会话记录 grep 报错 → NEEDS_COMMAND: yes', () => {
    const reply = 't1\n要 grep 原始会话，还得解压\nNEEDS_COMMAND: yes'
    expect(parseNeedsCommand(reply)).toBe(true)
    expect(parseChoice(reply, PRESETS)?.preset).toBe('t1')
  })

  it('读 README 总结要点 → NEEDS_COMMAND: no', () => {
    const reply = 't2\n只读普通文本，不需要命令\nNEEDS_COMMAND: no'
    expect(parseNeedsCommand(reply)).toBe(false)
    expect(parseChoice(reply, PRESETS)?.preset).toBe('t2')
  })

  it('查记忆里有没有记过某个决定 → NEEDS_COMMAND: no', () => {
    const reply = 't3\n只查长期记忆\nNEEDS_COMMAND: no'
    expect(parseNeedsCommand(reply)).toBe(false)
  })

  it('放歌或开灯 → NEEDS_COMMAND: no', () => {
    const reply = 't5\n媒体控制，不跑命令\nNEEDS_COMMAND: no'
    expect(parseNeedsCommand(reply)).toBe(false)
  })
})

interface Recorded {
  config?: Record<string, unknown>
  options?: Record<string, unknown>
  aborted?: boolean
}

function fakeLlm(chunks: Array<{ type: string; text?: string; reason?: Record<string, unknown> }>, record: Recorded = {}) {
  return {
    async prepareCall(config: Record<string, unknown>) {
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

function classifier(overrides: Partial<Parameters<typeof createLlmClassifier>[0]> = {}, warns: string[] = []) {
  return createLlmClassifier({
    llm: () => fakeLlm([{ type: 'text-delta', text: 't1 要动代码' }]),
    model: 'deepseek-official/deepseek-flash',
    effort: 'off',
    timeoutMs: 2000,
    warn: (message) => warns.push(message),
    ...overrides,
  })
}

/**
 * 按调用次序发不同的流：第 N 次 prepareCall 用 `rounds[N]`，越界就用最后一组。
 * 顺带把每次的 config 记进 `configs`，重试时能看清两发用的上限。
 */
function sequencedLlm(
  rounds: Array<Array<{ type: string; text?: string; reason?: Record<string, unknown> }>>,
  configs: Array<Record<string, unknown>> = [],
) {
  let index = 0
  return {
    async prepareCall(config: Record<string, unknown>) {
      configs.push(config)
      const chunks = rounds[Math.min(index, rounds.length - 1)] ?? []
      index += 1
      return {
        config: { temperature: 0 },
        async *stream() {
          for (const chunk of chunks) yield chunk
        },
      }
    },
  }
}

describe('createLlmClassifier', () => {
  it('一次调用就出档名：provider/model/effort 传对，缺省不写输出上限', async () => {
    const record: Recorded = {}
    const choice = await classifier({ llm: () => fakeLlm([{ type: 'text-delta', text: 't1 要动代码' }], record) }).classify(
      INPUT,
    )
    expect(choice).toEqual({ preset: 't1', why: '要动代码' })
    expect(record.config).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'off',
    })
    // 上限交给上游收：请求里不带 maxTokens（早先写死 200 被思考 token 吃满，0 字）。
    expect(record.config).not.toHaveProperty('maxTokens')
    expect(record.options?.system).toContain('t2（只读）')
  })

  it('显式给了 maxOutputTokens 就照传', async () => {
    const record: Recorded = {}
    await classifier({
      llm: () => fakeLlm([{ type: 'text-delta', text: 't1' }], record),
      maxOutputTokens: 900,
    }).classify(INPUT)
    expect(record.config).toMatchObject({ maxTokens: 900 })
  })

  it('显式上限被 max-tokens 截断、没吐字：warn 一行，再用两倍上限重试一次', async () => {
    const warns: string[] = []
    const configs: Array<Record<string, unknown>> = []
    const llm = sequencedLlm(
      [
        [{ type: 'finish', reason: { kind: 'max-tokens' } }],
        [{ type: 'text-delta', text: 't7 出方案' }, { type: 'finish', reason: { kind: 'stop' } }],
      ],
      configs,
    )
    const choice = await classifier({ llm: () => llm as never, maxOutputTokens: 800 }, warns).classify(INPUT)
    expect(choice).toEqual({ preset: 't7', why: '出方案' })
    expect(configs.map((config) => config.maxTokens)).toEqual([800, 1600])
    expect(warns.join('\n')).toContain('[dispatcher] 分类器输出被截断')
    expect(warns.join('\n')).toContain('上限 800')
  })

  it('截断后重试仍然 0 字：抛「没给出合法档名」，不静默', async () => {
    const warns: string[] = []
    const configs: Array<Record<string, unknown>> = []
    const llm = sequencedLlm([[{ type: 'finish', reason: { kind: 'max-tokens' } }]], configs)
    await expect(classifier({ llm: () => llm as never, maxOutputTokens: 800 }, warns).classify(INPUT)).rejects.toThrow(
      /合法档名/,
    )
    expect(configs).toHaveLength(2)
    expect(warns.join('\n')).toContain('[dispatcher] 分类器输出被截断')
    expect(warns.join('\n')).toContain('分类器没给出合法档名')
  })

  it('没设上限却撞上 max-tokens：换一个显式上限重试一次，不原地重跑', async () => {
    const warns: string[] = []
    const configs: Array<Record<string, unknown>> = []
    const llm = sequencedLlm(
      [
        [{ type: 'finish', reason: { kind: 'max-tokens' } }],
        [{ type: 'text-delta', text: 't2 只读查证' }, { type: 'finish', reason: { kind: 'stop' } }],
      ],
      configs,
    )
    const choice = await classifier({ llm: () => llm as never }, warns).classify(INPUT)
    // 第一发不给上限（上游自己收），第二发显式下 TRUNCATED_RETRY_TOKENS。
    expect(configs).toHaveLength(2)
    expect(configs[0]).not.toHaveProperty('maxTokens')
    expect(configs[1]).toMatchObject({ maxTokens: TRUNCATED_RETRY_TOKENS })
    expect(choice).toEqual({ preset: 't2', why: '只读查证' })
    expect(warns.join('\n')).toContain('未设上限')
  })

  it('没设上限、重试还是 0 字：抛「没给出合法档名」，不静默回默认档', async () => {
    const warns: string[] = []
    const configs: Array<Record<string, unknown>> = []
    const llm = sequencedLlm([[{ type: 'finish', reason: { kind: 'max-tokens' } }]], configs)
    await expect(classifier({ llm: () => llm as never }, warns).classify(INPUT)).rejects.toThrow(/合法档名/)
    expect(configs).toHaveLength(2)
    expect(warns.join('\n')).toContain('[dispatcher] 分类器输出被截断')
  })

  it('chunks 分片到达也拼得起来', async () => {
    const llm = fakeLlm([
      { type: 'text-delta', text: 't' },
      { type: 'text-delta', text: '2 ' },
      { type: 'text-delta', text: '只查不改' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const choice = (await classifier({ llm: () => llm }).classify(INPUT)) as ClassifyChoice
    expect(choice.preset).toBe('t2')
  })

  it('effort 是空串就不传 reasoningEffort', async () => {
    const record: Recorded = {}
    await classifier({ effort: '', llm: () => fakeLlm([{ type: 'text-delta', text: 't1' }], record) }).classify(INPUT)
    expect(record.config).not.toHaveProperty('reasoningEffort')
  })

  it('llm 服务不在就抛，不自己猜档', async () => {
    await expect(classifier({ llm: () => undefined }).classify(INPUT)).rejects.toThrow(/llm 服务不可用/)
  })

  it('没有档位直接抛', async () => {
    await expect(classifier().classify({ ...INPUT, presets: [] })).rejects.toThrow(/没有档位/)
  })

  it('模型回 finish/error 就抛', async () => {
    const llm = fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: '额度用完了' } } }])
    await expect(classifier({ llm: () => llm }).classify(INPUT)).rejects.toThrow(/额度用完了/)
  })

  it('回答里没有合法档名：抛，且警告里不带工单原文', async () => {
    const warns: string[] = []
    const llm = fakeLlm([{ type: 'text-delta', text: '我哪知道' }])
    await expect(classifier({ llm: () => llm }, warns).classify({ ...INPUT, goal: '机密目标：删库' })).rejects.toThrow(
      /合法档名/,
    )
    expect(warns.join('\n')).not.toContain('机密目标')
    expect(warns.join('\n')).toContain('deepseek-flash')
  })

  it('prepareCall 报错：只记模型和错误，不记 prompt', async () => {
    const warns: string[] = []
    const llm = {
      async prepareCall() {
        throw new Error('路由不存在')
      },
    }
    await expect(
      classifier({ llm: () => llm as never }, warns).classify({ ...INPUT, brief: '机密摘要' }),
    ).rejects.toThrow(/路由不存在/)
    expect(warns.join('\n')).toContain('路由不存在')
    expect(warns.join('\n')).not.toContain('机密摘要')
  })

  it('超时就 abort 并抛，不拖住开票', async () => {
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
    await expect(classifier({ llm: () => llm as never, timeoutMs: 20 }).classify(INPUT)).rejects.toThrow(
      /DISPATCHER_CLASSIFY_TIMEOUT/,
    )
    expect(signal?.aborted).toBe(true)
  })
})
