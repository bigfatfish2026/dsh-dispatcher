import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { TicketStore } from '../src/store'
import { createTicketBackend } from '../src/store/backend'
import { PgMirrorTicketStore, eventInsertSql, readPassword, resolvePgMirrorConfig } from '../src/store/pg'
import { SqliteTicketStore, openDatabase } from '../src/store/sqlite'
import type { PgEventRow, PgProjection, PgSink } from '../src/store/pg'
import type { TicketEvent } from '../src/store'
import type { TicketSnapshot } from '../src/store/events'

const dirs: string[] = []
const closers: { close(): void | Promise<void> }[] = []

afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!.close()
    } catch {
      // 主库可能已经被 mirror.close() 关过：afterEach 不再计较重复关。
    }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-pg-'))
  dirs.push(dir)
  return dir
}

/** 假 sink：不连网络，只记下写进来的行；可注入失败次数。 */
class FakeSink implements PgSink {
  readonly target = '127.0.0.1:5433/dsh.dispatcher'
  readonly rows = new Map<number, PgEventRow>()
  readonly tickets = new Map<string, PgProjection>()
  lastSeq = 0
  failInit = false
  failWrites = 0
  writes = 0
  inited = false
  closed = false

  async init(): Promise<void> {
    if (this.failInit) throw new Error('pg 连不上')
    this.inited = true
  }

  async maxSeq(): Promise<number> {
    return Math.max(0, ...this.rows.keys())
  }

  async write(rows: PgEventRow[], projections: PgProjection[], lastSeq: number): Promise<void> {
    if (this.failWrites > 0) {
      this.failWrites -= 1
      throw new Error('pg 写失败')
    }
    this.writes += 1
    // 与真实 SQL 的 ON CONFLICT (seq) DO NOTHING 对齐：已有 seq 整行保留。
    for (const row of rows) if (!this.rows.has(row.seq)) this.rows.set(row.seq, row)
    for (const projection of projections) this.tickets.set(projection.snapshot.id, projection)
    this.lastSeq = Math.max(this.lastSeq, lastSeq)
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 2, 0, 0, seconds)).toISOString()

function openEvent(id: string, seconds: number, goal = '双写探路'): TicketEvent {
  return { id, at: at(seconds), goal, status: 'open' }
}

function makeSource(): { source: SqliteTicketStore; file: string } {
  const file = join(tempDir(), 'tickets.db')
  const source = new SqliteTicketStore(file)
  closers.push(source)
  return { source, file }
}

describe('PgMirrorTicketStore', () => {
  it('sqlite 照常写，pg 异步补齐同样的事件行与投影', async () => {
    const { source } = makeSource()
    const sink = new FakeSink()
    const mirror = new PgMirrorTicketStore(source, sink, { syncMs: 100, batchSize: 10 })
    closers.push(mirror)

    mirror.append(openEvent('t-pg-1', 0))
    mirror.append({ id: 't-pg-1', at: at(1), status: 'running', owner: 'worker-1' })
    await mirror.drain()

    const sqliteRows = source.eventRowsSince(0)
    expect(sqliteRows).toHaveLength(2)
    expect([...sink.rows.values()].map((row) => row.seq)).toEqual(sqliteRows.map((row) => row.seq))
    expect([...sink.rows.values()].map((row) => row.payload)).toEqual(sqliteRows.map((row) => row.payload))
    expect(sink.tickets.get('t-pg-1')?.seq).toBe(2)
    expect(sink.tickets.get('t-pg-1')?.snapshot.status).toBe('running')
    expect(sink.lastSeq).toBe(2)
    // 读路径一个字节都不走 pg。
    expect(mirror.load()).toEqual(source.load())
  })

  it('pg 写失败不让 append 失败，退避后重试补齐', async () => {
    const { source } = makeSource()
    const sink = new FakeSink()
    sink.failWrites = 3
    const logs: string[] = []
    const mirror = new PgMirrorTicketStore(source, sink, { syncMs: 100, batchSize: 10 }, (message) => logs.push(message))
    closers.push(mirror)

    expect(() => mirror.append(openEvent('t-pg-2', 0))).not.toThrow()
    await mirror.drain()
    expect(source.load()).toHaveLength(1)
    expect(sink.rows.size).toBe(0)
    expect(logs.some((line) => line.includes('pg 镜像写失败'))).toBe(true)

    sink.failWrites = 0
    await mirror.drain()
    expect(sink.rows.size).toBe(1)
    expect(sink.tickets.get('t-pg-2')?.seq).toBe(1)
    expect(logs.some((line) => line.includes('127.0.0.1:5433/dsh.dispatcher'))).toBe(true)
  })

  it('进程重启后按 pg MAX(seq) 追平停机期间的事件', async () => {
    const { source, file } = makeSource()
    const sink = new FakeSink()
    const first = new PgMirrorTicketStore(source, sink, { syncMs: 100, batchSize: 10 })
    first.append(openEvent('t-pg-3', 0))
    await first.drain()
    expect(sink.rows.size).toBe(1)
    await first.close()
    closers.pop()

    // 镜像停着的时候，事件照常进 sqlite（第二条直接写库，模拟 dsh-events publish）。
    const raw = new DatabaseSync(file)
    raw
      .prepare('INSERT INTO events(seq, ticketId, type, payload, ts) VALUES(?, ?, ?, ?, ?)')
      .run(2, 't-pg-3', 'legacy', JSON.stringify({ id: 't-pg-3', at: at(1), status: 'done' }), at(1))
    raw.close()

    const reopened = new SqliteTicketStore(file)
    closers.push(reopened)
    const second = new PgMirrorTicketStore(reopened, sink, { syncMs: 100, batchSize: 10 })
    closers.push(second)
    await second.drain()

    expect(sink.rows.size).toBe(2)
    expect(sink.rows.get(2)?.ticketId).toBe('t-pg-3')
    expect(sink.tickets.get('t-pg-3')?.seq).toBe(2)
    expect(sink.tickets.get('t-pg-3')?.snapshot.status).toBe('done')
  })

  it('pg 完全连不上时，TicketStore 的读写照常', async () => {
    const { source } = makeSource()
    const sink = new FakeSink()
    sink.failInit = true
    const mirror = new PgMirrorTicketStore(source, sink, { syncMs: 100, batchSize: 10 })
    closers.push(mirror)
    const store = new TicketStore(mirror)

    const ticket = store.open('pg 挂了票台还得能用', '/tmp')
    expect(store.list()).toHaveLength(1)
    expect(store.get(ticket.id)?.goal).toBe('pg 挂了票台还得能用')
    await mirror.drain()
    expect(sink.rows.size).toBe(0)
  })

  it('未开 store.pg 时工厂原样返回 sqlite；开了才包 mirror', async () => {
    const dir = tempDir()
    const file = join(dir, 'tickets.db')
    const plain = createTicketBackend({ backend: 'sqlite', stateFile: file })
    expect(plain).toBeInstanceOf(SqliteTicketStore)
    ;(plain as SqliteTicketStore).close()

    const env = join(dir, 'pg.env')
    writeFileSync(env, 'POSTGRES_PASSWORD=not-printed\n', { mode: 0o600 })
    const mirrored = createTicketBackend({
      backend: 'sqlite',
      stateFile: file,
      pg: { enabled: true, host: '127.0.0.1', port: 1, passwordFile: env },
    })
    expect(mirrored).toBeInstanceOf(PgMirrorTicketStore)
    expect(mirrored.location).toContain('-> pg 127.0.0.1:1/dsh.dispatcher')
    await (mirrored as PgMirrorTicketStore).close()
    closers.pop()
  })
})

describe('pg 配置与凭据', () => {
  it('密码只从文件按键取，缺文件/缺键报错不带值', () => {
    const dir = tempDir()
    const env = join(dir, 'pg.env')
    writeFileSync(env, '# 注释\nexport OTHER=x\nPOSTGRES_PASSWORD="s3cret"\n', { mode: 0o600 })
    expect(readPassword(env, 'POSTGRES_PASSWORD')).toBe('s3cret')
    expect(() => readPassword(join(dir, 'missing.env'), 'POSTGRES_PASSWORD')).toThrow(/missing\.env/)
    expect(() => readPassword(env, 'NOPE')).toThrow(/没有键 NOPE/)
  })

  it('schema/密码键只认普通标识符，默认值跟工单一致', () => {
    expect(resolvePgMirrorConfig({})).toMatchObject({
      host: '127.0.0.1',
      port: 5433,
      database: 'dsh',
      schema: 'dispatcher',
      passwordFile: join(homedir(), 'pg.env'),
      passwordKey: 'POSTGRES_PASSWORD',
    })
    expect(() => resolvePgMirrorConfig({ schema: 'bad schema' })).toThrow(/不是合法标识符/)
    expect(() => resolvePgMirrorConfig({ passwordKey: 'a-b' })).toThrow(/不是合法键名/)
  })
})

describe('pg 镜像搬 eventId / version', () => {
  /** 把 dispatcher 兜底的五列 `events` 补成 dsh-events 的形状（它自己就是这么 ALTER 的）。 */
  function addEventMeta(file: string): DatabaseSync {
    const db = openDatabase(file)
    db.exec(
      'ALTER TABLE events ADD COLUMN eventId TEXT; ' +
        "ALTER TABLE events ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
    )
    return db
  }

  it('sqlite 有这两列时镜像行带上真值，直写的老行为仍是 NULL / 0', async () => {
    const file = join(tempDir(), 'meta.db')
    const setup = addEventMeta(file)
    // dsh-events publish 落的那一条：eventId 是 uuid，version 是注册版本。
    setup
      .prepare('INSERT INTO events(seq, ticketId, type, payload, ts, eventId, version) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(1, 't-meta-1', 'dispatcher.ticket.published', JSON.stringify(openEvent('t-meta-1', 0)), at(0), 'evt-abc', 3)
    setup.close()

    const source = new SqliteTicketStore(file)
    closers.push(source)
    const sink = new FakeSink()
    const mirror = new PgMirrorTicketStore(source, sink, { syncMs: 100, batchSize: 10 })
    closers.push(mirror)

    mirror.append({ id: 't-meta-1', at: at(1), status: 'running' })
    await mirror.drain()

    expect(sink.rows.get(1)?.eventId).toBe('evt-abc')
    expect(sink.rows.get(1)?.version).toBe(3)
    expect(sink.rows.get(2)?.eventId).toBeNull()
    expect(sink.rows.get(2)?.version).toBe(0)
  })

  it('INSERT 列清单带上两列，冲突子句是 DO NOTHING（已有值不被覆盖成 NULL / 0）', () => {
    const sql = eventInsertSql('dispatcher', 2)
    expect(sql).toContain('"eventId"')
    expect(sql).toContain('version')
    expect(sql).toContain('ON CONFLICT (seq) DO NOTHING')
    expect(sql).not.toContain('DO UPDATE')
    expect(sql.match(/\$\d+/g)).toHaveLength(14)
  })

  it('同 seq 第二次写入整行保留，不把已有 eventId / version 冲掉', async () => {
    const sink = new FakeSink()
    sink.rows.set(7, {
      seq: 7,
      ticketId: 't-meta-3',
      type: 'legacy',
      payload: '{}',
      ts: at(0),
      eventId: 'keep-me',
      version: 9,
    })
    await sink.write(
      [{ seq: 7, ticketId: 't-meta-3', type: 'legacy', payload: '{}', ts: at(0), eventId: null, version: 0 }],
      [],
      7,
    )
    expect(sink.rows.get(7)?.eventId).toBe('keep-me')
    expect(sink.rows.get(7)?.version).toBe(9)
  })
})

// 让类型检查知道 snapshot 的形状确实是 TicketSnapshot：投影里存的必须是折好的票。
const _typecheck: TicketSnapshot | undefined = undefined
void _typecheck
