/**
 * 选档分类器：真调一次小模型，问它这张活该派给哪个档。
 *
 * 只做一件事：拼 prompt、调 `ctx.llm`、把回答解析成一个档名 + 一句理由。档位
 * 名单从调用方给的注册表快照来（`ClassifyInput.presets`），这个文件里没有
 * 任何档名——加档删档只动 profile。
 *
 * 三条边界：
 *
 * - **失败就是失败。** 超时、报错、模型不存在、回答里没有合法档名，一律抛；
 *   回落默认档是 `publish.ts` 的事，这一层不许自己猜一个档。
 * - **日志里没有 prompt。** 一张票的 goal/brief 是使用方写的话，落进日志再被谁
 *   读走都是泄漏。只记模型、耗时、结论和一行原因。
 * - **链路形状按 `dsh-session-title-llm` 抄**（`lib/index.js:160-215`）：
 *   `prepareCall(config, signal, configure)` → `call.stream({...call.config, ...})`。
 *   这个包不依赖 `dsh-llm`，所以下面按结构收窄，测试塞假的 llm 就行。
 */
import type { ClassifyChoice, Classifier, ClassifyInput, PresetInfo } from './publish'

/** `ctx.llm` 里票台用到的那两栏。 */
export interface LlmStreamChunk {
  type: string
  text?: string
  reason?: { kind?: string; failure?: { message?: string; code?: string } }
}

export interface LlmPreparedCall {
  config: Record<string, unknown>
  stream(options: Record<string, unknown>): AsyncIterable<LlmStreamChunk>
}

export interface LlmService {
  prepareCall(
    config: { provider: string; model: string } & Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model: unknown) => Record<string, unknown>,
  ): Promise<LlmPreparedCall>
}

export interface ClassifierDeps {
  /** 惰性取 `ctx.llm`：服务没起来时只有选档失败，别的照常。 */
  llm: () => LlmService | undefined
  /** `provider/model`，例如 `deepseek-official/deepseek-flash`。 */
  model: string
  /** 推理档 id；空串 = 不传，用路由默认。 */
  effort: string
  timeoutMs: number
  /**
   * 回答最多多少 token。**缺省不传**：`maxTokens` 不写进请求，由上游按自己的
   * 规则收（DeepSeek 官方文档：不传时非思考 8K、思考 64K）。早先写死 200 的那次
   * 教训在这——deepseek-v4.1-flash 的思考 token 也算在 max_tokens 里，200 被吃满
   * 后 finish=max-tokens、一个 text-delta 都没有，每张票都悄悄回落 t1
   * （2026-11-24 t-mwuus0y2：usage.jsonl 23:23:52.649，out=200、stop=length）。
   * 传了值就按值的来，出缺口时用两倍值重试一次。
   */
  maxOutputTokens?: number
  warn?: (message: string) => void
}

const CLASSIFY_TIMEOUT_CODE = 'DISPATCHER_CLASSIFY_TIMEOUT'

/** 输出被截断时的日志前缀：进 logger，也进 stderr（见 src/index.ts 的 STDERR_MARKERS）。 */
export const CLASSIFY_TRUNCATED = '[dispatcher] 分类器输出被截断'

/** 时限内没回话就 abort：这个 promise 已经没用了，别把开票卡住。 */
export class TimeoutReason extends Error {
  readonly code = CLASSIFY_TIMEOUT_CODE
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`${CLASSIFY_TIMEOUT_CODE} after ${timeoutMs}ms`)
    this.name = 'TimeoutReason'
    this.timeoutMs = timeoutMs
  }
}

/**
 * `@deepseek-ai/dsh-timeout` 的 `deadline()` 同款：上游取消 + 定时 abort 融成
 * 一个信号，dispose 清定时器。抄进来是因为本包不依赖它（依赖面只有 cordis /
 * schemastery / dsh-tools），而行为就这三行，抄比多一个运行时依赖便宜。
 */
export function deadline(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
  makeReason: () => Error,
): { signal: AbortSignal; dispose(): void } {
  if (!(timeoutMs > 0)) {
    return { signal: upstream ?? new AbortController().signal, dispose() {} }
  }
  const timer = new AbortController()
  const handle = setTimeout(() => timer.abort(makeReason()), timeoutMs)
  // 定时器不该拖住进程退出；测试里 fake timer 没有 unref 也能跑。
  ;(handle as unknown as { unref?: () => void }).unref?.()
  return {
    signal: upstream ? AbortSignal.any([upstream, timer.signal]) : timer.signal,
    dispose() {
      clearTimeout(handle)
    },
  }
}

/** `provider/model` → 两栏。只按第一个斜杠切，模型名里带斜杠是合法的。 */
export function parseModelRoute(model: string): { provider: string; model: string } {
  const trimmed = model.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) {
    // 选档和命令判定共用这一句，文案别写死 classifyModel。
    throw new Error(`模型路由要写成 provider/model（现在：${trimmed || '(空)'}）`)
  }
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
}

function presetLine(preset: PresetInfo): string {
  const name = preset.name?.trim()
  const detail = (preset.description ?? preset.whenToUse ?? '').trim()
  const head = name ? `${preset.id}（${name}）` : preset.id
  return detail ? `- ${head}：${detail}` : `- ${head}`
}

/**
 * system prompt：档位表 + 一条硬判据 + 输出格式。
 *
 * 「查日志/会话记录/压缩包算要命令」这几句必须留着：模型很容易把「看一下
 * 这个仓库」判成只读档，子会话拿到手就发现没有 bash。
 */
export function buildClassifySystem(presets: readonly PresetInfo[]): string {
  return [
    '你是派活分诊：读一张待派工单，从下面这几个档里挑一个给子会话。',
    '档位：',
    ...presets.map(presetLine),
    '先判断一件事：干完这张活，这个任务需要不需要真的运行程序（后面叫"要命令"）。',
    '要命令的包括但不限于：跑 bash 或脚本、grep/find/sed/awk、zstd/gzip 解压、journalctl/systemctl、git 命令、ps/top、curl、编译、跑测试、统计排序去重。',
    '注意：日志、会话记录、备份包不是普通文本文件——它们多半是压缩的、或者散在几十个文件里，查它们必须用命令，算要命令。',
    '真正不用命令的只有：读工作区里的普通文本或图片、查长期记忆和向量索引、上网搜资料。',
    '档位和判断必须配套：要命令就不给描述里没有命令工具的小档；不用命令也不给带命令工具的重档，除非任务明显要改文件。',
    '例外：活是「给方案、不写代码」——技术选型、要不要做、怎么做、给一份能照着敲的分步——哪怕中途要 grep/翻日志/解压查证，也给只有 write 没有 bash 的那档（描述里写「出方案不写代码」的那个）；它查证不用 bash 也能干完。',
    '贵模型档（描述里明写 GPT / Claude 的那两档）只接够量的活：任务书明写要 GPT / Claude，或者活本身是难审的代码、要深挖的 bug、要出方案的技术选型，就给它们；改一两处、跑一条命令这种照旧给小档，别往贵档送。',
    '两个贵档分工：GPT 那档是审计和排故——要跑命令边查边审（读代码、翻日志、grep、蹲现场），不改文件；Claude 那档是出方案——查证完交一份能照着敲的步骤，不改既有代码。',
    '拿不准时：要动手改盘或要跑命令的，写 yes 并给 t1（常规，工具最全）；纯查证、产出是方案不是代码的，给出方案不写代码的那档，NEEDS_COMMAND 写 no。宁可多给命令，不要让子会话进去才发现没工具。',
    '任务书里已经写明"需要执行命令"的，直接 yes。',
    '例子：翻会话记录 grep 报错 → t1，yes（要解压和 grep）；读 README 总结要点 → t2，no；查记忆里有没有记过某个决定 → t3，no；放歌或开灯 → t5，no；任务书写了「要 Claude 出方案」或「要不要上某个库、给一份能照着敲的改造方案」→ 出方案那档，no；任务书写了「要 GPT 深挖这个 bug」→ 审计那档，yes。',
    '只输出三样：第一行档名（原样照抄上面的 id），第二行一句理由，最后一行 NEEDS_COMMAND: yes|no。别写解释、别写别的档。',
  ].join('\n')
}

export function buildClassifyInput(input: ClassifyInput): string {
  const lines = [`目标：${input.goal}`, `摘要：${input.brief}`]
  if (input.dir) lines.push(`工作目录：${input.dir}`)
  return lines.join('\n')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 宽容解析：多余引号、句号、`档位：` 前缀、后面跟一句理由都认。
 *
 * 只认整词：`t1` 不能命中 `t10`，也不能命中 `at1x`。同一段里出现多个档名时
 * 取最先出现的那个——模型的第一个词通常就是结论。
 */
/**
 * 分类器的第三行：`NEEDS_COMMAND: yes|no`。
 *
 * 只有 yes / no 两态加「没写」；认 true/false 和中文是给模型手滑留的余地。
 * 没写就返回 undefined——这时选档守卫只看关键词兜底，不把「没表态」当成「不要」。
 */
export function parseNeedsCommand(text: string): boolean | undefined {
  const found = /NEEDS_COMMAND\s*[:：]\s*(yes|no|true|false|是|否)/i.exec(text)
  if (!found?.[1]) return undefined
  const value = found[1].toLowerCase()
  return value === 'yes' || value === 'true' || value === '是'
}

export function parseChoice(text: string, presets: readonly PresetInfo[]): ClassifyChoice | undefined {
  const ids = presets.map((preset) => preset.id).filter((id) => id.length > 0)
  if (ids.length === 0) return undefined
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    let best: { id: string; at: number } | undefined
    for (const id of ids) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(id)}(?![A-Za-z0-9_-])`)
      const found = pattern.exec(line)
      if (!found) continue
      if (!best || found.index < best.at) best = { id, at: found.index }
    }
    if (!best) continue
    // 理由 = 档名后面那一截；同一行没有就借下一行的第一句。
    let why = line.slice(best.at + best.id.length)
    why = why.replace(/^[\s：:，,。.\-—"'「」（）()【】\[\]]+/, '')
    if (!why) {
      const next = lines.slice(index + 1).find((candidate) => candidate.trim().length > 0) ?? ''
      why = next.trim()
    }
    why = why.replace(/[\s。.;；]+$/, '').trim()
    // 理由不许太长：它是给人看的一行，不是模型的思考过程。
    const shortened = Array.from(why).slice(0, 120).join('')
    const needsCommand = parseNeedsCommand(text)
    return {
      preset: best.id,
      ...(shortened ? { why: shortened } : {}),
      ...(needsCommand !== undefined ? { needsCommand } : {}),
    }
  }
  return undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 一次请求的产出：拼起来的 text-delta、结束原因、这次请求带没带上限。 */
interface Attempt {
  text: string
  /** `finish` chunk 的 kind；流没收尾就 undefined。 */
  finish: string | undefined
  /**
   * 这次请求写没写 `maxTokens`。没写 = 上游自己的规则在收；重试时如果仍然不写，
   * 换来的还是同一份上限，所以重试要显式下一个上限（见下面 `retryCap`）。
   */
  capped: boolean
}

/**
 * 没配 `maxOutputTokens` 却撞上 `max-tokens` 时，重试那一次显式下的上限。
 *
 * 正常部署不配这一项（见 `ClassifierDeps.maxOutputTokens`）：不写 maxTokens 时上游按
 * 自己那套收（思考 token 也算在里面），档位判断要吐的三行可能被思考吃掉。这时候
 * 「再问一次、还是不给上限」等于原地重跑，得给一个大到足够、又不会放飞的数。
 */
export const TRUNCATED_RETRY_TOKENS = 1_024

/** 真分类器。所有失败都抛，回落由 publish.ts 做。 */
export function createLlmClassifier(deps: ClassifierDeps): Classifier {
  const warn = deps.warn ?? (() => {})

  /** 发一次请求，把流读完。`cap` 为 undefined = 不写 maxTokens，上游自己收。 */
  const attempt = async (
    input: ClassifyInput,
    llm: LlmService,
    route: { provider: string; model: string },
    effort: string,
    signal: AbortSignal,
    cap: number | undefined,
  ): Promise<Attempt> => {
    const call = await llm.prepareCall(
      { ...route, ...(effort ? { reasoningEffort: effort } : {}), ...(cap === undefined ? {} : { maxTokens: cap }) },
      signal,
    )
    const options: Record<string, unknown> = {
      ...call.config,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: buildClassifyInput(input) }],
        },
      ],
      system: buildClassifySystem(input.presets),
      signal,
    }
    let text = ''
    let finish: string | undefined
    for await (const chunk of call.stream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') {
        const kind = chunk.reason?.kind
        finish = kind
        if (kind === 'error' || kind === 'aborted') {
          throw new Error(`模型报错：${chunk.reason?.failure?.message ?? kind}`)
        }
      }
    }
    return { text, finish, capped: cap !== undefined }
  }

  return {
    async classify(input: ClassifyInput): Promise<ClassifyChoice> {
      if (input.presets.length === 0) throw new Error('没有档位可选')
      const llm = deps.llm()
      if (!llm?.prepareCall) throw new Error('llm 服务不可用：选不了档')
      const route = parseModelRoute(deps.model)
      const effort = deps.effort.trim()
      const scoped = deadline(undefined, deps.timeoutMs, () => new TimeoutReason(deps.timeoutMs))
      const startedAt = Date.now()
      try {
        let result = await attempt(input, llm, route, effort, scoped.signal, deps.maxOutputTokens)
        // 输出被截断就再问一次，不管上限是谁下的：给了上限用两倍顶上；没给上限
        // （线上默认）就用一个显式上限——同一个上限重跑一遍是白跑，换一个才有
        // 意义。整个 classify 仍然在 timeoutMs 内收工，这条没变。
        if (result.finish === 'max-tokens') {
          warn(
            `${CLASSIFY_TRUNCATED}（${route.model}，${deps.maxOutputTokens === undefined ? '未设上限' : `上限 ${deps.maxOutputTokens}`}，${result.text.length} 字）`,
          )
          const budget = deps.timeoutMs - (Date.now() - startedAt)
          if (budget > 0) {
            const retryCap = result.capped ? (deps.maxOutputTokens ?? 0) * 2 : TRUNCATED_RETRY_TOKENS
            const retry = deadline(undefined, budget, () => new TimeoutReason(deps.timeoutMs))
            try {
              const wider = await attempt(input, llm, route, effort, retry.signal, retryCap)
              if (wider.text.length > result.text.length) result = wider
            } finally {
              retry.dispose()
            }
          }
        }
        // 被时限掐断时流会正常结束、一个字都没有；这时候要报超时，别误报「没给出档名」。
        if (scoped.signal.aborted) {
          throw (scoped.signal.reason as Error | undefined) ?? new TimeoutReason(deps.timeoutMs)
        }
        const choice = parseChoice(result.text, input.presets)
        if (!choice) {
          // 回答本身不记：里面可能带着工单原文。
          warn(`[dispatcher] 分类器没给出合法档名（${route.model}，${result.text.length} 字），用默认档`)
          throw new Error('模型没给出合法档名')
        }
        return choice
      } catch (error) {
        warn(
          `[dispatcher] 分类器失败（${route.provider}/${route.model}，${Date.now() - startedAt}ms）：${messageOf(error)}`,
        )
        throw error
      } finally {
        scoped.dispose()
      }
    },
  }
}
