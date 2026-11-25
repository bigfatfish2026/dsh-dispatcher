import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TicketStore, pending } from '../src/store'
import { cleanTempDirs, mountPlugin } from './helpers/plugin-harness'
import type { FakePluginHost } from './helpers/plugin-harness'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  cleanTempDirs()
})

/** A log with fixed timestamps: the order under test is not the clock's. */
function logFile(lines: Array<Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-reports-'))
  dirs.push(dir)
  const file = join(dir, 'tickets.jsonl')
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8')
  return file
}

const T = (seconds: number): string => new Date(Date.UTC(2026, 10, 3, 0, 0, seconds)).toISOString()

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>

function mount(file: string): { call: Call; file: string } {
  const host = mountPlugin({ config: { stateFile: file } })
  return { call: (name, args) => host.call(name, args), file }
}

/** One ticket, three reports; the first one is already read. */
function ticketWithReports(extra: Array<Record<string, unknown>> = []): string {
  return logFile([
    { id: 't-open', at: T(0), goal: '修报告工具', brief: '修报告工具', status: 'open' },
    { id: 't-open', at: T(1), report: { id: 'r-1', text: '第一条：存储抽层落盘' } },
    { id: 't-open', at: T(2), delivered: { kind: 'report', id: 'r-1' } },
    { id: 't-open', at: T(3), report: { id: 'r-2', text: '第二条：工具写完' } },
    { id: 't-open', at: T(4), report: { id: 'r-3', text: '第三条：测试全绿' } },
    ...extra,
  ])
}

interface ReportView {
  n: number
  id: string
  at: string
  text: string
  read: boolean
  truncated?: boolean
}

interface ReportsOutput {
  tickets: Array<{ id: string; status: string; goal: string; pendingReports: number; reports: ReportView[] }>
  returned: number
  markedRead: number
}

interface ListOutput {
  tickets: Array<{ id: string; pendingReports: number }>
}

describe('dispatch_report 归属', () => {
  /** 一张已派出子会话的票：publisher 是 session-main，worker 是 worker-p1。 */
  function probeTicket(): string {
    return logFile([
      {
        kind: 'published',
        id: 't-own',
        at: T(0),
        goal: '只写自己的票',
        brief: '报告归属',
        publisher: 'session-main',
        preset: 't1',
        presetSource: 'fallback',
        requestId: 'req-report-own',
      },
      { kind: 'spawned', id: 't-own', at: T(1), cause: 'tool', workerId: 'worker-p1', preset: 't1' },
    ])
  }

  function rows(file: string): Array<Record<string, unknown>> {
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  function callWith(host: FakePluginHost, agent: unknown, text: string): Promise<unknown> {
    return host.call('dispatch_report', { id: 't-own', text }, { agent: agent as never })
  }

  it('自己名下的 worker 能报：追加一行 reported，票状态不动', async () => {
    const file = probeTicket()
    const host = mountPlugin({ config: { stateFile: file } })
    const out = (await callWith(host, host.makeAgent('subagent', 'worker-p1'), '干完了')) as {
      id: string
      pendingReports: number
    }
    expect(out).toMatchObject({ id: 't-own', pendingReports: 1 })
    const last = rows(file).at(-1)!
    expect(last).toMatchObject({ kind: 'reported', id: 't-own' })
    expect((last.report as { text: string }).text).toBe('干完了')
    const ticket = new TicketStore(file).get('t-own')!
    expect(ticket.status).toBe('running')
  })

  it('别人的 worker 与不是开票方的主会话都拒收，库里一行都不多', async () => {
    const file = probeTicket()
    const host = mountPlugin({ config: { stateFile: file } })
    const before = rows(file).length
    await expect(callWith(host, host.makeAgent('subagent', 'worker-other'), '冒名报告')).rejects.toThrow(
      /不挂在当前 worker 名下/,
    )
    await expect(callWith(host, host.makeAgent(undefined, 'session-other'), '越权报告')).rejects.toThrow(
      /不是这个会话开的/,
    )
    expect(rows(file)).toHaveLength(before)
    expect(new TicketStore(file).get('t-own')!.reports).toHaveLength(0)
  })
})

describe('dispatch_read', () => {
  it('默认只返回未读，读完标记已读，«n 归零', async () => {
    const file = ticketWithReports()
    const { call } = mount(file)

    const output = (await call('dispatch_read', { id: 't-open' })) as ReportsOutput
    expect(output.returned).toBe(2)
    expect(output.markedRead).toBe(2)
    expect(output.tickets).toHaveLength(1)
    expect(output.tickets[0]!.pendingReports).toBe(0)
    // n 是该票完整报告列表里的 1 起序号：已读那条不返回，但号不能被顶掉。
    expect(output.tickets[0]!.reports.map((report) => report.n)).toEqual([2, 3])
    expect(output.tickets[0]!.reports.map((report) => report.text)).toEqual([
      '第二条：工具写完',
      '第三条：测试全绿',
    ])
    expect(output.tickets[0]!.reports.every((report) => report.read === false)).toBe(true)

    // 票上确实记了已读：pending 归零，dispatch_list 的 «n 跟着归零。
    expect(pending(new TicketStore(file).get('t-open')!.reports)).toHaveLength(0)
    const listed = (await call('dispatch_list', {})) as ListOutput
    expect(listed.tickets.find((ticket) => ticket.id === 't-open')!.pendingReports).toBe(0)

    // 再读一轮：没有未读了。
    const again = (await call('dispatch_read', { id: 't-open' })) as ReportsOutput
    expect(again).toMatchObject({ tickets: [], returned: 0, markedRead: 0 })
  })

  it('limit 挡下的不标已读，下一轮接着读', async () => {
    const file = ticketWithReports()
    const { call } = mount(file)

    // 三条报告、第一条已读：limit 给 1，只该取走「第二条」。
    const first = (await call('dispatch_read', { id: 't-open', limit: 1 })) as ReportsOutput
    expect(first.returned).toBe(1)
    expect(first.markedRead).toBe(1)
    expect(first.tickets[0]!.reports[0]!.n).toBe(2)
    // 被 limit 挡下的那条还挂着。
    expect(first.tickets[0]!.pendingReports).toBe(1)
    expect(pending(new TicketStore(file).get('t-open')!.reports)).toHaveLength(1)

    const second = (await call('dispatch_read', { id: 't-open' })) as ReportsOutput
    expect(second.returned).toBe(1)
    expect(second.tickets[0]!.reports[0]!.n).toBe(3)
    expect(second.tickets[0]!.pendingReports).toBe(0)
  })

  it('includeRead 把整段历史都带回来，已读的不重复记账', async () => {
    const file = ticketWithReports()
    const { call } = mount(file)
    await call('dispatch_read', { id: 't-open' })

    const output = (await call('dispatch_read', { id: 't-open', includeRead: true })) as ReportsOutput
    expect(output.returned).toBe(3)
    expect(output.markedRead).toBe(0)
    expect(output.tickets[0]!.reports.map((report) => report.n)).toEqual([1, 2, 3])
    expect(output.tickets[0]!.reports.every((report) => report.read === true)).toBe(true)
    expect(output.tickets[0]!.reports[0]!.text).toBe('第一条：存储抽层落盘')
  })

  it('省略 id：只读有未读的未结票，limit 跨票生效', async () => {
    const file = logFile([
      { id: 't-a', at: T(0), goal: 'A', status: 'open' },
      { id: 't-a', at: T(1), report: { id: 'a-1', text: 'A 的报告' } },
      { id: 't-b', at: T(2), goal: 'B', status: 'running' },
      { id: 't-b', at: T(3), report: { id: 'b-1', text: 'B 的报告' } },
      // 已关票上的报告不该被顺手读掉：得按 id 点名。
      { id: 't-done', at: T(4), goal: 'C', status: 'done' },
      { id: 't-done', at: T(5), report: { id: 'c-1', text: 'C 的报告' } },
    ])
    const { call } = mount(file)

    const first = (await call('dispatch_read', { limit: 1 })) as ReportsOutput
    expect(first.returned).toBe(1)
    expect(first.tickets.map((ticket) => ticket.id)).toEqual(['t-a'])

    const second = (await call('dispatch_read', { limit: 1 })) as ReportsOutput
    expect(second.tickets.map((ticket) => ticket.id)).toEqual(['t-b'])

    const third = (await call('dispatch_read', {})) as ReportsOutput
    expect(third.returned).toBe(0)
    expect(pending(new TicketStore(file).get('t-done')!.reports)).toHaveLength(1)
  })

  it('已关票按 id 点名才读得到，已读正文照给', async () => {
    const file = logFile([
      { id: 't-done', at: T(0), goal: '收工', status: 'done' },
      { id: 't-done', at: T(1), report: { id: 'd-1', text: '交付：三次提交、两次 tag' } },
      { id: 't-done', at: T(2), delivered: { kind: 'report', id: 'd-1' } },
    ])
    const { call } = mount(file)

    const quiet = (await call('dispatch_read', { id: 't-done' })) as ReportsOutput
    expect(quiet.returned).toBe(0)

    const output = (await call('dispatch_read', { id: 't-done', includeRead: true })) as ReportsOutput
    expect(output.returned).toBe(1)
    expect(output.markedRead).toBe(0)
    expect(output.tickets[0]!.reports[0]).toMatchObject({ n: 1, text: '交付：三次提交、两次 tag', read: true })
  })

  it('不传 maxChars 就不裁：4001 字照样整段给，不带 truncated', async () => {
    const long = 'x'.repeat(4001)
    const file = logFile([
      { id: 't-long', at: T(0), goal: '长报告', status: 'open' },
      { id: 't-long', at: T(1), report: { id: 'l-1', text: long } },
      { id: 't-long', at: T(2), report: { id: 'l-2', text: '短的' } },
    ])
    const { call } = mount(file)

    const output = (await call('dispatch_read', { id: 't-long' })) as ReportsOutput
    const [first, second] = output.tickets[0]!.reports
    expect(first!.text).toBe(long)
    expect(first!.truncated).toBeUndefined()
    // 没截的条目不许带 truncated: undefined——工具层不接受 undefined 字段。
    expect(second!.truncated).toBeUndefined()
  })

  it('不传 maxChars 就整段返回，几万字一个字不少', async () => {
    const long = 'x'.repeat(9000)
    const file = logFile([
      { id: 't-long', at: T(0), goal: '长报告', status: 'open' },
      { id: 't-long', at: T(1), report: { id: 'l-1', text: long } },
    ])
    const { call } = mount(file)

    const output = (await call('dispatch_read', { id: 't-long' })) as ReportsOutput
    const [report] = output.tickets[0]!.reports
    expect(report!.text).toBe(long)
    expect(report!.truncated).toBeUndefined()
  })

  it('真报告 25980 字（票 t-mwbd4iss-00po 那一轮）：不传 maxChars 逐字相等', async () => {
    // 正文取自 ~/.dsh/dispatcher/tickets.db 里 t-mwbd4iss-00po 的报告
    // e-mwbd9dem-mtcg，String.length 25980。这里按同样的长度与首尾造一份等价长文，
    // 不把三万字塞进仓库。
    const LONG_HEAD = '票 t-mwbd4iss-00po 第一轮：dsh-ego 从原语到开票的八层，全部只读挖完。'
    const LONG_TAIL = '\n卡点：无。'
    const long = LONG_HEAD + 'y'.repeat(25980 - LONG_HEAD.length - LONG_TAIL.length) + LONG_TAIL
    const file = logFile([
      { id: 't-long', at: T(0), goal: '超长报告', status: 'open' },
      { id: 't-long', at: T(1), report: { id: 'l-1', text: long } },
    ])
    const { call } = mount(file)

    const output = (await call('dispatch_read', { id: 't-long' })) as ReportsOutput
    const [report] = output.tickets[0]!.reports
    expect(report!.text.length).toBe(25980)
    expect(report!.text).toBe(long)
    expect(report!.truncated).toBeUndefined()

    // 行数仍由 limit 管，跟 maxChars 无关：两条报告默认 limit 20 都回来。
    const second = logFile([
      { id: 't-long', at: T(0), goal: '超长报告', status: 'open' },
      { id: 't-long', at: T(1), report: { id: 'l-1', text: long } },
      { id: 't-long', at: T(2), report: { id: 'l-2', text: '第二条' } },
    ])
    const both = (await mount(second).call('dispatch_read', { id: 't-long' })) as ReportsOutput
    expect(both.tickets[0]!.reports.map((one) => one.text)).toEqual([long, '第二条'])
  })

  it('传 maxChars 才截：正数按字截并标 truncated，0 / 负数 / 不传都不裁', async () => {
    const long = 'z'.repeat(5000)
    const logs = (): string =>
      logFile([
        { id: 't-long', at: T(0), goal: '长报告', status: 'open' },
        { id: 't-long', at: T(1), report: { id: 'l-1', text: long } },
      ])

    const small = (await mount(logs()).call('dispatch_read', { id: 't-long', maxChars: 10 })) as ReportsOutput
    expect(small.tickets[0]!.reports[0]).toMatchObject({ text: 'z'.repeat(10), truncated: true })

    // 同一张票另起一轮：0、负数与不传一个样，都整段返回。
    for (const args of [{}, { id: 't-long' }, { id: 't-long', maxChars: 0 }, { id: 't-long', maxChars: -1 }]) {
      const output = (await mount(logs()).call('dispatch_read', { ...args, id: 't-long' })) as ReportsOutput
      expect(output.tickets[0]!.reports[0]!.text).toBe(long)
      expect(output.tickets[0]!.reports[0]!.truncated).toBeUndefined()
    }
  })

  it('坏票 id 当场报错，不静默给一份空报告', async () => {
    const { call } = mount(ticketWithReports())
    await expect(call('dispatch_read', { id: 't-nope' })).rejects.toThrow(/没有票 t-nope/)
  })

  it('读报告只追加 delivered：状态和报告条数一个都不动', async () => {
    const file = ticketWithReports()
    const { call } = mount(file)
    const output = (await call('dispatch_read', { id: 't-open' })) as ReportsOutput
    expect(output.markedRead).toBe(2)

    const after = new TicketStore(file).get('t-open')!
    expect(after.status).toBe('open')
    expect(after.reports).toHaveLength(3)
    expect(pending(after.reports)).toHaveLength(0)
  })
})
