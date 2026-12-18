import { afterEach, describe, expect, it, vi } from 'vitest'
import { mirrorsToStderr } from '../src/index'

/**
 * `mirrorsToStderr` 是「这句日志除了 logger 要不要再抄一份到 stderr」的唯一开关：
 * 本机 `ctx.logger` 不落 journald，能不能 `journalctl | grep` 到全看这里。
 *
 * 两个方向都要钉住：白名单里的必须进（否则又静默几周），白名单外的必须不进
 * （否则 journal 被白名单重装、worker deny 这类刷屏灌满）。判据是精确前缀，
 * 不是整个 `[dispatcher]`：后者会把上面这些每会话一次的行一并抄进 stderr。
 */
describe('mirrorsToStderr', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('白名单：提示段裁剪', () => {
    expect(mirrorsToStderr('[dispatcher] pruned 2 tools: tool:a, tool:b')).toBe(true)
  })

  it('白名单：分类器失败与回落默认档', () => {
    expect(mirrorsToStderr('[dispatcher] 分类器失败（magpie/ustb-sal/deepseek-v4.1-flash，63ms）：boom')).toBe(true)
    expect(mirrorsToStderr('[dispatcher] 分类器没给出合法档名（ustb-sal/deepseek-v4.1-flash，12 字），用默认档')).toBe(
      true,
    )
    expect(mirrorsToStderr('[dispatcher] 分类器没给出结论，用默认档 t1：timeout')).toBe(true)
    expect(mirrorsToStderr('[dispatcher] 分类器给了不存在的档 t9，用默认档 t1')).toBe(true)
  })

  it('白名单：命令判定失败与输出截断', () => {
    expect(mirrorsToStderr('[dispatcher] 命令判定失败（magpie/ustb-sal/deepseek-v4.1-flash，63ms）：boom；退回关键词表，没命中')).toBe(
      true,
    )
    expect(mirrorsToStderr('[dispatcher] 命令判定输出被截断（ustb-sal/deepseek-v4.1-flash，未设上限，0 字）')).toBe(true)
    expect(mirrorsToStderr('[dispatcher] 命令判定没给结论，交回关键词兜底：timeout')).toBe(true)
  })

  it('白名单：分类器输出被截断', () => {
    expect(mirrorsToStderr('[dispatcher] 分类器输出被截断（ustb-sal/deepseek-v4.1-flash，未设上限，0 字）')).toBe(true)
  })

  // 名单读口抛错时，日志里就剩这一句「返回空表」：留痕全靠它。
  it('白名单：工具名单读取失败', () => {
    expect(mirrorsToStderr('[dispatcher] globalToolNames 读取失败，返回空表：boom')).toBe(true)
    expect(mirrorsToStderr('[dispatcher] registry.names() 读取失败，返回空表：boom')).toBe(true)
  })

  // 驳回不建票、不派活，票面和事件里都看不到：journal 是唯一账本。
  it('白名单：开票轮与执行轮选档驳回', () => {
    expect(
      mirrorsToStderr(
        '[dispatcher] 选档驳回 rule=needs-command-no-bash preset=t2 publisher=session-main source=llm brief=拆票台 goal=要真的用 bash 跑命令 原因=任务要执行命令',
      ),
    ).toBe(true)
    expect(
      mirrorsToStderr(
        '[dispatcher] 执行轮选档驳回 票=t-1 rule=not-allowed preset=t9 source=default brief=查源码 原因=不在 allowedPresets（t1）里；票挂起等人换档，不照派',
      ),
    ).toBe(true)
  })

  // 2026-12-18：插件整个掉出装配树六小时，journald 里连一句「它曾经在」都没有。
  // 装载/卸载这两行是唯一能 grep 到的「在不在」。
  it('白名单：装载与卸载各一行', () => {
    expect(mirrorsToStderr('[dispatcher] loaded v2.3.0 tools=11')).toBe(true)
    expect(mirrorsToStderr('[dispatcher] disposed')).toBe(true)
  })

  it('白名单外：量大的 warn 只走 logger', () => {
    expect(mirrorsToStderr('[dispatcher] allowedPresets 里有注册表没有的档：t9（这几档永远选不到）')).toBe(false)
    expect(mirrorsToStderr('[dispatcher] router whitelist dropped 1 name(s)')).toBe(false)
    expect(mirrorsToStderr('票 t-1 的状态通知没发出去：gone')).toBe(false)
  })

  // 精确前缀的边界：这两句带 `[dispatcher]` 但不在白名单里，绝不能因为前缀相同就进。
  it('白名单外：白名单重装与 worker deny 不抄 stderr', () => {
    expect(
      mirrorsToStderr('[dispatcher] router whitelist installed on the main session (15/15 tools registered)'),
    ).toBe(false)
    expect(mirrorsToStderr('[dispatcher] worker subagents hide 7 tool(s): memory_save, memory_recall')).toBe(false)
  })

  it('前缀不对就不算：判据是开头不是包含', () => {
    // 句子中间出现关键字不算。
    expect(mirrorsToStderr('前缀不对 [dispatcher] 分类器失败')).toBe(false)
    expect(mirrorsToStderr('')).toBe(false)
  })
})
