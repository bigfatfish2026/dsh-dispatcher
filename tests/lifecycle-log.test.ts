import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index'
import { TOOL_NAMES } from '../src/protocol'
import { cleanTempDirs, fakePluginHost, testConfig } from './helpers/plugin-harness'

/**
 * 装载与卸载各一行是要能在 journald 里一眼看出「它在不在」的（2026-12-18：
 * 插件掉出装配树六小时，`dispatch_*` 全 unknown，journald 里一行线索都没有，
 * dsh 的插件加载失败也不写 journald）。所以三条都要钉住：
 *
 * - 装载那行在 apply 的第一行（装配半路抛错时也得已经落过）；
 * - 版本号来自 package.json，工具数来自 TOOL_NAMES，不许手写字面量；
 * - 两行都抄进 stderr——journald 收的就是 stderr（ctx.logger 在本机不落盘）。
 */
afterEach(() => {
  vi.restoreAllMocks()
  cleanTempDirs()
})

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const LOADED = `[dispatcher] loaded v${pkg.version} tools=${Object.keys(TOOL_NAMES).length}`

describe('装载/卸载日志', () => {
  it('apply 第一行记 loaded：版本取自 package.json，工具数取自 TOOL_NAMES', () => {
    const host = fakePluginHost()
    apply(host.ctx as never, testConfig())
    expect(host.infos[0]).toBe(LOADED)
    expect(LOADED).toMatch(/^\[dispatcher] loaded v\d+\.\d+\.\d+ tools=\d+$/)
    host.dispose()
  })

  it('scope dispose 之后记一条 disposed', () => {
    const host = fakePluginHost()
    apply(host.ctx as never, testConfig())
    expect(host.infos).not.toContain('[dispatcher] disposed')
    host.dispose()
    expect(host.infos).toContain('[dispatcher] disposed')
  })

  it('两条都抄一份进 stderr（journald 收的就是它）', () => {
    const writes: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    const host = fakePluginHost()
    apply(host.ctx as never, testConfig())
    host.dispose()
    const text = writes.join('')
    expect(text).toContain(LOADED)
    expect(text).toContain('[dispatcher] disposed')
  })

  // 那次事故的形态：装配没走完，工具一个没注册。loaded 已经落过，才能跟
  // 后续「没有 disposed、没有工具」对上是哪一拍断的。
  it('装配中途抛错时，loaded 已经落过', () => {
    const host = fakePluginHost()
    ;(host.ctx.tools as { register: (definition: unknown) => unknown }).register = () => {
      throw new Error('registry boom')
    }
    expect(() => apply(host.ctx as never, testConfig())).toThrow('registry boom')
    expect(host.infos[0]).toBe(LOADED)
    host.dispose()
  })
})
