import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TicketStore, createTicketBackend, foldEvents, resolveDbFile } from '../src/store'
import type { TicketBackend } from '../src/store/backend'
import type { TicketEvent } from '../src/store'
import { JsonlTicketStore } from '../src/store/jsonl'
import { SqliteTicketStore } from '../src/store/sqlite'
import { TicketLog } from '../src/store/log'
import { installStore } from '../src/installers/store'
import type { Config } from '../src/config'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-backend-'))
  dirs.push(dir)
  return join(dir, 'tickets.jsonl')
}

/**
 * 一个不碰盘的后端：只把事件记在数组里。门面对它一无所知——这就是「以后换
 * redis/sqlite、业务代码不改」的实证。
 */
class MemoryBackend implements TicketBackend {
  readonly location = 'memory://tickets'
  private events: TicketEvent[] = []
  private version = 0
  private seen = 0

  changed(): boolean {
    return this.seen !== this.version
  }

  load(): TicketEvent[] {
    this.seen = this.version
    return [...this.events]
  }

  append(event: TicketEvent): void {
    this.events.push(event)
    this.version += 1
  }

  get appended(): number {
    return this.events.length
  }
}

describe('存储后端选择', () => {
  it('默认 jsonl：路径原样交给 JsonlTicketStore', () => {
    const file = tempFile()
    const backend = createTicketBackend({ stateFile: file })
    expect(backend).toBeInstanceOf(JsonlTicketStore)
    expect(backend.location).toBe(file)
  })

  it('redis 只留名字，选了就抛未实现', () => {
    expect(() => createTicketBackend({ backend: 'redis', stateFile: tempFile() })).toThrow(/还没实现/)
  })

  it('库文件路径推导：.jsonl → .db，别的名字追加 .db，不拿日志文件当库', () => {
    expect(resolveDbFile('/srv/home/.dsh/dispatcher/tickets.jsonl')).toBe(
      '/srv/home/.dsh/dispatcher/tickets.db',
    )
    expect(resolveDbFile('/tmp/tickets.log')).toBe('/tmp/tickets.log.db')
    expect(resolveDbFile('/tmp/tickets.db')).toBe('/tmp/tickets.db')
    expect(resolveDbFile('/tmp/tickets.jsonl', '/tmp/custom/other.db')).toBe('/tmp/custom/other.db')
  })

  it('sqlite 已接：默认按 stateFile 换后缀，显式 dbFile 优先', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatcher-backend-'))
    dirs.push(dir)
    const stateFile = join(dir, 'tickets.jsonl')
    const derived = createTicketBackend({ backend: 'sqlite', stateFile })
    expect(derived).toBeInstanceOf(SqliteTicketStore)
    expect(derived.location).toBe(join(dir, 'tickets.db'))
    ;(derived as SqliteTicketStore).close()

    const explicit = join(dir, 'custom', 'tickets.db')
    const backend = createTicketBackend({ backend: 'sqlite', stateFile, dbFile: explicit })
    expect(backend.location).toBe(explicit)
    ;(backend as SqliteTicketStore).close()
  })

  it('不认识的后端名当场报错，不悄悄退回 jsonl', () => {
    expect(() => createTicketBackend({ backend: 'postgres', stateFile: tempFile() })).toThrow(/不认识/)
  })
})

describe('门面只认 TicketBackend 接口', () => {
  it('换一个内存后端，开票/改状态/报告/已读记账照旧跑', () => {
    const backend = new MemoryBackend()
    const store = new TicketStore(backend)

    const ticket = store.open('build llvm', '/tmp/llvm', '编译 LLVM')
    store.update(ticket.id, { status: 'running', owner: 'worker 1', ownerId: 'session-abc' })
    const input = store.appendInput(ticket.id, 'also build clang')
    store.markDelivered(ticket.id, 'input', input.entry.id)
    const report = store.appendReport(ticket.id, 'llvm 好了')
    store.update(ticket.id, { status: 'done', note: '交付' })
    // 读报告 = 再追加一条 delivered，不改报告那一行。
    store.markDelivered(ticket.id, 'report', report.entry.id)

    const listed = store.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: ticket.id, status: 'done', owner: 'worker 1', note: '交付' })
    expect(listed[0]!.inputs[0]!.delivered).toBe(true)
    expect(listed[0]!.reports[0]!.delivered).toBe(true)
    // 投影和「整份重放再 fold」是同一份结果，换后端也一样。
    expect(listed).toEqual(foldEvents(backend.load()).sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
    // 每次写都是一条新事件，没有原地改：开票 1 + 状态 1 + input 1 + 已读 1 + 报告 1 + 状态 1 + 已读 1。
    expect(backend.appended).toBe(7)
  })

  it('门面自己的写也会让 changed() 归零：下一次 get 不重折', () => {
    const backend = new MemoryBackend()
    const store = new TicketStore(backend)
    const ticket = store.open('a')
    const first = store.get(ticket.id)
    expect(store.get(ticket.id)).toBe(first)
    expect(backend.changed()).toBe(false)
  })
})

/** 最小 ctx：只收 ctx.effect 的 disposer，模拟 Cordis 卸载时倒序调用。 */
function effectHost() {
  const stops: Array<() => void> = []
  const ctx = {
    effect(callback: () => () => void) {
      const stop = callback()
      stops.push(stop)
      return stop
    },
    provide() {
      return () => {}
    },
  }
  return {
    ctx,
    stops,
    dispose() {
      for (const stop of [...stops].reverse()) stop()
    },
  }
}

function storeConfig(stateFile: string, overrides: Record<string, unknown> = {}): Config {
  return {
    stateFile,
    store: { backend: 'jsonl' },
    snapshotEnabled: false,
    briefMaxColumns: 20,
    waitingMinutes: 12,
    blockedMinutes: 60,
    ...overrides,
  } as unknown as Config
}

describe('卸载收尾', () => {
  it('TicketLog.dispose 清掉投影与旁路订阅，之后读写仍正确', () => {
    const log = new TicketLog(new MemoryBackend())
    const ticket = log.open('a')
    let calls = 0
    log.onCommitted(() => {
      calls += 1
    })
    log.update(ticket.id, { status: 'running' })
    expect(calls).toBe(1)

    log.dispose()
    log.dispose()
    log.update(ticket.id, { status: 'done' })
    expect(calls).toBe(1)
    expect(log.get(ticket.id)?.status).toBe('done')
  })

  it('store 安装器卸载时 dispose TicketLog，旁路订阅不再触发', () => {
    const file = tempFile()
    const host = effectHost()
    const installed = installStore(host.ctx as never, storeConfig(file), {
      warn: () => {},
      info: () => {},
      service: () => undefined,
    })
    const ticket = installed.log.open('a')
    let calls = 0
    installed.log.onCommitted(() => {
      calls += 1
    })
    installed.log.update(ticket.id, { status: 'running' })
    expect(calls).toBe(1)

    host.dispose()
    installed.log.update(ticket.id, { status: 'done' })
    expect(calls).toBe(1)
  })

  it('store 安装器卸载时关闭 sqlite backend，重复卸载不抛', () => {
    const file = tempFile()
    const host = effectHost()
    const installed = installStore(
      host.ctx as never,
      storeConfig(file, { store: { backend: 'sqlite' } }),
      { warn: () => {}, info: () => {}, service: () => undefined },
    )
    installed.log.open('a')
    expect(installed.log.list()).toHaveLength(1)

    host.dispose()
    // 库句柄真的关了：再读会撞 database is not open。
    expect(() => installed.log.list()).toThrow(/not open/)
    // 再跑一遍所有 disposer：close 外层有一次性保护。
    expect(() => {
      for (const stop of host.stops) stop()
    }).not.toThrow()
  })
})
