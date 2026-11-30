import { afterEach, describe, expect, it, vi } from 'vitest'
import { mirrorsToStderr } from '../src/index'

/**
 * `mirrorsToStderr` 是「这句日志除了 logger 要不要再抄一份到 stderr」的唯一开关：
 * 本机 `ctx.logger` 不落 journald，能不能 `journalctl | grep` 到全看这里。
 *
 * 两个方向都要钉住：白名单里的必须进（否则又静默几周），白名单外的必须不进
 * （否则 journal 被白名单重装、worker deny 这类刷屏灌满）。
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

  it('白名单外：量大的 warn 只走 logger', () => {
    expect(mirrorsToStderr('[dispatcher] allowedPresets 里有注册表没有的档：t9（这几档永远选不到）')).toBe(false)
    expect(mirrorsToStderr('[dispatcher] router whitelist dropped 1 name(s)')).toBe(false)
    expect(mirrorsToStderr('票 t-1 的状态通知没发出去：gone')).toBe(false)
    // 判据是前缀不是包含：句子中间出现关键字不算。
    expect(mirrorsToStderr('前缀不对 [dispatcher] 分类器失败')).toBe(false)
    expect(mirrorsToStderr('')).toBe(false)
  })
})
