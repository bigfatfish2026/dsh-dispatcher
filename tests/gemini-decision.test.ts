/**
 * D2：命令判定的第二层（gemini-decision，走 magpie 网关的 /v1/systemone）。
 *
 * 盯三件事：
 *   1. 客户端六项校验：HTTP 2xx / answers 形状 / 候选 / prob 键集合 / Σp / confidence 一致；
 *      任何一项不过都返回 ok:false，绝不把半个答案交给调用方；
 *   2. 开关关着时 classifyNeedsCommand 一次 decision 请求都不发，结论与接入前一致；
 *   3. 开着时排在强信号之后、大模型之前（2026-11-25 t-mwvek2ds 定的顺序）：置信度过门槛
 *      就采信（yes/no 都算数），只问一次大模型；置信度不够 / 超时 / 报错才落到大模型；
 *      强信号命中时连 decision 都不问。
 *
 * 所有 decision 都是本机假的 http 服务，一个字节都不往外发。
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { classifyNeedsCommand } from '../src/tickets/classify-command'
import type { CommandJudgeDeps, NeedsCommandInput } from '../src/tickets/classify-command'
import { createGeminiDecision, geminiDecisionCfgOf } from '../src/tickets/gemini-decision'
import { DEFAULT_COMMAND_KEYWORDS } from '../src/tickets/preset-guard'

/* ── 假桥 ─────────────────────────────────────────────────────────── */

interface Bridge {
  baseUrl: string
  requests: Array<Record<string, unknown>>
  close: () => Promise<void>
}

/**
 * 起一个本机假桥。handler(body, res) 自己决定回什么；不给 handler 就永不响应（测超时）。
 */
async function startBridge(handler?: (body: Record<string, unknown>, res: ServerResponse) => void): Promise<Bridge> {
  const requests: Array<Record<string, unknown>> = []
  const sockets = new Set<import('node:net').Socket>()
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body: Record<string, unknown>
      try {
        body = JSON.parse(raw) as Record<string, unknown>
      } catch {
        body = { raw }
      }
      requests.push(body)
      if (handler) handler(body, res)
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function replyWith(body: unknown, status = 200) {
  return (_reqBody: Record<string, unknown>, res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
}

/** 桥的 answer 形状：choice 是判出来的键，置信度在 probabilities[choice]。 */
function answerOf(choice: string, confidence: number, probabilities: Record<string, number>) {
  return { answers: { q1: { type: 'choice', choice, confidence, probabilities } } }
}

const CRITERIA = { yes: '要执行命令', no: '不用执行命令' }

/* ── 客户端：六项校验 ─────────────────────────────────────────────── */

describe('gemini-decision 客户端', () => {
  it('正常答案原样回，请求里带 model / state / choice 题', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.92, { yes: 0.92, no: 0.08 })))
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    const result = await client.ask({ state: '一句话事实', instructions: '选一个', criteria: CRITERIA })
    await bridge.close()

    expect(result.ok).toBe(true)
    expect(result.choice).toBe('yes')
    expect(result.confidence).toBe(0.92)
    expect(bridge.requests).toHaveLength(1)
    const sent = bridge.requests[0] as {
      model: string
      state: string
      questions: { q1: { type: string; criteria: Record<string, string> } }
    }
    expect(sent.model).toBe('gemini-decision-1')
    expect(sent.state).toBe('一句话事实')
    expect(sent.questions.q1.type).toBe('choice')
    expect(Object.keys(sent.questions.q1.criteria)).toEqual(['yes', 'no'])
  })

  it('HTTP 400 直接失败，原因带状态码', async () => {
    const bridge = await startBridge(replyWith({ error: 'region' }, 400))
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    const result = await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })
    await bridge.close()
    expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: 'http_400' })
  })

  it('坏 JSON / 缺 answers 都算失败', async () => {
    const badJson = await startBridge((_reqBody, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{not json')
    })
    const client1 = createGeminiDecision({ enabled: true, baseUrl: badJson.baseUrl, timeoutMs: 1000 })
    expect((await client1.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason).toBe('bad_json')
    await badJson.close()

    const noAnswers = await startBridge(replyWith({ answers: [] }))
    const client2 = createGeminiDecision({ enabled: true, baseUrl: noAnswers.baseUrl, timeoutMs: 1000 })
    expect((await client2.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason).toBe('shape')
    await noAnswers.close()
  })

  it('choice 不在候选里 → choice_not_candidate', async () => {
    const bridge = await startBridge(replyWith(answerOf('keep', 0.9, { yes: 0.1, no: 0.9 })))
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    expect((await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason)
      .toBe('choice_not_candidate')
    await bridge.close()
  })

  it('probabilities 键集合必须与 criteria 完全相等', async () => {
    const missing = await startBridge(replyWith(answerOf('yes', 0.9, { yes: 0.9 })))
    const client1 = createGeminiDecision({ enabled: true, baseUrl: missing.baseUrl, timeoutMs: 1000 })
    expect((await client1.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason)
      .toBe('prob_keys')
    await missing.close()

    const extra = await startBridge(replyWith(answerOf('yes', 0.9, { yes: 0.9, no: 0, maybe: 0.1 })))
    const client2 = createGeminiDecision({ enabled: true, baseUrl: extra.baseUrl, timeoutMs: 1000 })
    expect((await client2.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason)
      .toBe('prob_keys')
    await extra.close()
  })

  it('Σp 必须落在 1±1e-6，超了算 prob_sum', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.9, { yes: 0.9, no: 0.5 })))
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    expect((await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason)
      .toBe('prob_sum')
    await bridge.close()
  })

  it('confidence 与 p[choice] 不一致算 bad_confidence', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.7, { yes: 0.9, no: 0.1 })))
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    expect((await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason)
      .toBe('bad_confidence')
    await bridge.close()
  })

  it('超时 → timeout，不重试（只发一次）', async () => {
    const bridge = await startBridge()
    const client = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 100 })
    expect((await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason).toBe('timeout')
    expect(bridge.requests).toHaveLength(1)
    await bridge.close()
  })

  it('开关关着不发请求；配置归一 enabled 只认严格 true', async () => {
    const cfg = geminiDecisionCfgOf({ enabled: 'true', timeoutMs: 10 })
    expect(cfg.enabled).toBe(false)
    expect(cfg.timeoutMs).toBe(200)
    const client = createGeminiDecision({ enabled: false })
    expect((await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })).reason).toBe('disabled')
  })
})

/* ── 接线：强信号之后先问 decision，再问大模型 ─────────────────────── */

const README_GOAL: NeedsCommandInput = { goal: '读一下 README，写三句摘要', brief: '写摘要' }
const GIT_GOAL: NeedsCommandInput = { goal: '翻一遍仓库历史，用 git 看半年前那次改动', brief: '查仓库历史' }

/** 模型调用必失败：prepareCall 直接抛。 */
function brokenLlm() {
  return {
    async prepareCall() {
      throw new Error('路由不存在')
    },
  }
}

/** 会回一句话的假模型；`calls` 数这张活到底调了几次大模型。 */
function replyingLlm(text: string, counter: { calls: number }) {
  return {
    async prepareCall() {
      counter.calls += 1
      return {
        config: { temperature: 0 },
        async *stream() {
          yield { type: 'text-delta', text }
        },
      }
    },
  }
}

/** 起一个开着的 decision 客户端，并给 deps 补齐默认值。 */
function judgeWith(
  bridge: Bridge,
  overrides: Partial<CommandJudgeDeps> = {},
  warns: string[] = [],
): { run: (input: NeedsCommandInput) => ReturnType<typeof classifyNeedsCommand>; warns: string[] } {
  const decide = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
  return {
    warns,
    run: (input) =>
      classifyNeedsCommand(input, {
        llm: () => brokenLlm() as never,
        model: 'deepseek/deepseek-flash',
        effort: 'off',
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
        warn: (message) => warns.push(message),
        decide,
        ...overrides,
      }),
  }
}

/** 请求路径钉在 /v1/systemone：地址换到 magpie 网关之后路径跟着换过。 */
describe('decision 请求走网关的 /v1/systemone', () => {
  it('打到 <baseUrl>/v1/systemone，不是老的 /systemone', async () => {
    const paths: string[] = []
    const bridge = await startBridge((_body, res) => replyWith(answerOf('yes', 0.9, { yes: 0.9, no: 0.1 }))(_body, res))
    const original = bridge.baseUrl
    const client = createGeminiDecision({ enabled: true, baseUrl: original, timeoutMs: 1000 })
    // 用假 fetch 截路径，别依赖桩服务自己能不能看见 req.url
    const realFetch = globalThis.fetch
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      paths.push(String(input))
      return realFetch(input, init)
    }) as typeof fetch
    try {
      await client.ask({ state: 'x', instructions: '选一个', criteria: CRITERIA })
    } finally {
      globalThis.fetch = realFetch
    }
    await bridge.close()
    expect(paths).toHaveLength(1)
    expect(paths[0]).toBe(`${original}/v1/systemone`)
  })
})

describe('classifyNeedsCommand × decision（D2，decision 优先）', () => {
  it('开关关着：不问 decision，直接大模型，照旧出 source=llm', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.99, { yes: 0.99, no: 0.01 })))
    const counter = { calls: 0 }
    const warns: string[] = []
    const verdict = await classifyNeedsCommand(README_GOAL, {
      llm: () => replyingLlm('NEEDS_COMMAND: no', counter) as never,
      model: 'deepseek/deepseek-flash',
      effort: 'off',
      timeoutMs: 50,
      keywords: DEFAULT_COMMAND_KEYWORDS,
      warn: (message) => warns.push(message),
      decide: createGeminiDecision({ enabled: false, baseUrl: bridge.baseUrl }),
    })
    expect(verdict).toEqual({ needsCommand: false, source: 'llm' })
    expect(counter.calls).toBe(1)
    expect(bridge.requests).toHaveLength(0)
    expect(warns.join('\n')).not.toContain('gemini:call')
    await bridge.close()
  })

  it('decision 判 yes 且置信度够 → 直接采纳，一次大模型都不调', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.92, { yes: 0.92, no: 0.08 })))
    const counter = { calls: 0 }
    const { run, warns } = judgeWith(bridge, { llm: () => replyingLlm('NEEDS_COMMAND: no', counter) as never })
    const verdict = await run(GIT_GOAL)
    expect(verdict).toEqual({ needsCommand: true, source: 'gemini' })
    expect(counter.calls).toBe(0)
    expect(bridge.requests).toHaveLength(1)
    const sent = bridge.requests[0] as {
      state: string
      questions: { q1: { criteria: Record<string, string> } }
    }
    expect(sent.state).toContain('翻一遍仓库历史')
    expect(Object.keys(sent.questions.q1.criteria)).toEqual(['yes', 'no'])
    expect(warns.join('\n')).toContain('gemini:call site=dispatcher.command')
    expect(warns.join('\n')).toContain('gemini:use site=dispatcher.command taken=1 why=advice_yes')
    expect(warns.join('\n')).toContain('[dispatcher] 命令判定完成（')
    expect(warns.join('\n')).toContain('needsCommand=yes source=gemini')
    expect(warns.join('\n')).not.toContain('source=llm')
    await bridge.close()
  })

  it('decision 判 no 且置信度够 → 也采信，不调大模型', async () => {
    const bridge = await startBridge(replyWith(answerOf('no', 0.95, { yes: 0.05, no: 0.95 })))
    const counter = { calls: 0 }
    const { run, warns } = judgeWith(bridge, { llm: () => replyingLlm('NEEDS_COMMAND: yes', counter) as never })
    expect(await run(README_GOAL)).toEqual({ needsCommand: false, source: 'gemini' })
    expect(counter.calls).toBe(0)
    expect(warns.join('\n')).toContain('gemini:use site=dispatcher.command taken=1 why=advice_no')
    expect(warns.join('\n')).toContain('needsCommand=no source=gemini')
    await bridge.close()
  })

  it('decision 低置信 → 落到大模型，且只调一次大模型', async () => {
    const bridge = await startBridge(replyWith(answerOf('yes', 0.7, { yes: 0.7, no: 0.3 })))
    const counter = { calls: 0 }
    const { run, warns } = judgeWith(bridge, { llm: () => replyingLlm('NEEDS_COMMAND: yes', counter) as never })
    expect(await run(GIT_GOAL)).toEqual({ needsCommand: true, source: 'llm' })
    expect(bridge.requests).toHaveLength(1)
    expect(counter.calls).toBe(1)
    expect(warns.join('\n')).toContain('gemini:use site=dispatcher.command taken=0 why=below_threshold')
    expect(warns.join('\n')).toContain('needsCommand=yes source=llm')
    await bridge.close()
  })

  it('decision 超时 → 落到大模型，只调一次大模型；模型挂了才退回词表', async () => {
    const bridge = await startBridge() // 永不响应
    const counter = { calls: 0 }
    const warns: string[] = []
    const decide = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 100 })
    // 用 README 那句：GIT_GOAL 自带 git，模型判 no 会被词表拦下，验不出「落到大模型」。
    const verdict = await classifyNeedsCommand(README_GOAL, {
      llm: () => replyingLlm('NEEDS_COMMAND: no', counter) as never,
      model: 'deepseek/deepseek-flash',
      effort: 'off',
      timeoutMs: 50,
      keywords: DEFAULT_COMMAND_KEYWORDS,
      warn: (message) => warns.push(message),
      decide,
    })
    expect(verdict).toEqual({ needsCommand: false, source: 'llm' })
    expect(counter.calls).toBe(1)
    expect(bridge.requests).toHaveLength(1)
    expect(warns.join('\n')).toContain('gemini:fail site=dispatcher.command kind=network ms=')
    expect(warns.join('\n')).toContain('needsCommand=no source=llm')
    await bridge.close()
  })

  it('decision 400 → 落到大模型，日志记 gemini:fail kind=region_400', async () => {
    const bridge = await startBridge(replyWith({ error: 'region' }, 400))
    const counter = { calls: 0 }
    const { run, warns } = judgeWith(bridge, { llm: () => replyingLlm('NEEDS_COMMAND: yes', counter) as never })
    expect(await run(GIT_GOAL)).toEqual({ needsCommand: true, source: 'llm' })
    expect(counter.calls).toBe(1)
    expect(warns.join('\n')).toContain('gemini:fail site=dispatcher.command kind=region_400')
    await bridge.close()
  })

  it('decision 超时 + 大模型也挂 → 退回关键词表，命中 git', async () => {
    const bridge = await startBridge()
    const warns: string[] = []
    const verdict = await classifyNeedsCommand(GIT_GOAL, {
      llm: () => brokenLlm() as never,
      model: 'deepseek/deepseek-flash',
      effort: 'off',
      timeoutMs: 50,
      keywords: DEFAULT_COMMAND_KEYWORDS,
      warn: (message) => warns.push(message),
      decide: createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 100 }),
    })
    expect(verdict).toEqual({ needsCommand: true, source: 'keyword', matchedKeyword: 'git' })
    expect(warns.join('\n')).toContain('命令判定失败')
    expect(warns.join('\n')).toContain('退回关键词表，命中「git」')
    expect(warns.filter((line) => line.startsWith('[dispatcher] 命令判定失败'))).toHaveLength(1)
    await bridge.close()
  })

  it('强信号命中 → 连 decision 都不问，也不调模型', async () => {
    const bridge = await startBridge(replyWith(answerOf('no', 0.99, { yes: 0.01, no: 0.99 })))
    const warns: string[] = []
    const decide = createGeminiDecision({ enabled: true, baseUrl: bridge.baseUrl, timeoutMs: 1000 })
    const verdict = await classifyNeedsCommand(
      { goal: '这活需要执行命令：跑 npm test', brief: '跑测试' },
      {
        llm: () => {
          throw new Error('不该调模型')
        },
        model: 'deepseek/deepseek-flash',
        effort: 'off',
        timeoutMs: 50,
        keywords: DEFAULT_COMMAND_KEYWORDS,
        warn: (message) => warns.push(message),
        decide,
      },
    )
    expect(verdict).toEqual({ needsCommand: true, source: 'strong', matchedKeyword: '需要执行命令' })
    expect(bridge.requests).toHaveLength(0)
    expect(warns.join('\n')).toContain('source=strong')
    await bridge.close()
  })
})
