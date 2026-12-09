/**
 * PostgreSQL 镜像后端：sqlite 仍是唯一事实源，pg 只是第二份写。
 *
 * 为什么这么做（TicketBackend 全同步、node-postgres 全异步）：
 * - `TicketBackend.load/changed/append` 是同步契约，调用链（TicketLog → desk →
 *   dispatch_* 工具 → 子会话）一路同步，改成 async 会牵动几十个调用点；这一期
 *   不切读路径，没理由付这笔钱。
 * - 所以这一层只做装饰器：读全部委托给 `SqliteTicketStore`，写先同步落 sqlite
 *   （成功即提交，调用方拿到的仍是同步回执），再把「sqlite 里 seq 大于游标的事件
 *   行 + 对应 tickets 投影」异步搬进 pg。pg 慢、pg 挂、pg 写错都不影响票台。
 * - 不另建内存重试队列：游标就是队列。每次 flush 从 `pg MAX(seq)` 和 sqlite 实际
 *   最大 seq 取小者当水位，按 seq 批量补；进程重启、pg 停机一段时间后重启，都
 *   只要接着水位往后写。批量写入与 lastSeq 更新在同一个 pg 事务里，重复写靠
 *   `ON CONFLICT (seq) DO NOTHING` 幂等。
 * - 事件行搬的是 `EVENT_COLUMNS` 那七列：除 payload 元数据外，还包括 dsh-events
 *   写在 sqlite 侧、pg 表里也有的 `eventId` / `version`。加列时两边一起改，别只
 *   看前五列（漏过这两列，pg 里一直是 NULL / 0）。
 *
 * 同步语义怎么在 pg 上「复刻」：不复刻。票语义只归 sqlite，pg 是最终一致的
 * 镜像；双写窗口内对账按 seq 做集合差，不需要逐条同步确认。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { TICKET_COLUMNS, projectionRow } from './sqlite'
import type { TicketBackend } from './backend'
import type { TicketEvent, TicketSnapshot } from './events'
import type { SqliteTicketStore } from './sqlite'

/**
 * 一条待镜像的事件行：形状与 sqlite `events` 表一致。
 *
 * `eventId` / `version` 由 dsh-events 在 publish 时写入 sqlite；dispatcher 直写
 * 的老路径与没挂 dsh-events 的库没有这两列，按 NULL / 0 搬（pg 侧列默认值同）。
 */
export interface PgEventRow {
  seq: number
  ticketId: string
  type: string
  payload: string
  ts: string
  eventId?: string | null
  version?: number
}

/** 一条待镜像的投影：折好的票 + 它折到第几条事件。 */
export interface PgProjection {
  snapshot: TicketSnapshot
  seq: number
}

/** 镜像落点。真实现走 node-postgres；测试注入假实现，不碰网络。 */
export interface PgSink {
  /** 人看的落点，给日志用；不许包含密码。 */
  readonly target: string
  /** 建 schema / 表 / 索引（幂等），并校验能连上。 */
  init(): Promise<void>
  /** pg 里已有的最大事件 seq；空库返回 0。 */
  maxSeq(): Promise<number>
  /** 一个事务里写入事件行、投影与 lastSeq。重复 seq 幂等。 */
  write(rows: PgEventRow[], projections: PgProjection[], lastSeq: number): Promise<void>
  close(): Promise<void>
}

/** `store.pg` 的配置形状（config.ts 的 Schema 与这里一一对应）。 */
export interface PgMirrorConfig {
  enabled?: boolean
  host?: string
  port?: number
  database?: string
  user?: string
  schema?: string
  passwordFile?: string
  passwordKey?: string
  syncMs?: number
  batchSize?: number
}

/** 解析后的配置：默认值已经补齐。 */
export interface ResolvedPgMirror {
  host: string
  port: number
  database: string
  user: string
  schema: string
  passwordFile: string
  passwordKey: string
  syncMs: number
  batchSize: number
}

/** 默认落点跟工单一致：本机 pg 容器 127.0.0.1:5433，库 dsh，schema dispatcher。 */
export const DEFAULT_PG_MIRROR: ResolvedPgMirror = {
  host: '127.0.0.1',
  port: 5433,
  database: 'dsh',
  user: 'postgres',
  schema: 'dispatcher',
  passwordFile: join(homedir(), 'pg.env'),
  passwordKey: 'POSTGRES_PASSWORD',
  syncMs: 1000,
  batchSize: 200,
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * 列名进 SQL 前统一加引号规则：全小写裸写（seq/type/payload），驼峰必须带引号。
 * pg 会把不带引号的 `ticketId` 折成 `ticketid`，而票库 schema 里是驼峰列。
 */
function quote(identifier: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(identifier) ? identifier : `"${identifier}"`
}

/** 镜像事件行的列序；INSERT 与参数按它排，改这里就是改两边。 */
const EVENT_COLUMNS = ['seq', 'ticketId', 'type', 'payload', 'ts', 'eventId', 'version'] as const

/**
 * 批量事件 INSERT 的 SQL。列清单与 `ON CONFLICT` 语义都只在这一处，单测直接
 * 断言这段文本。
 *
 * 冲突时用 `DO NOTHING` 而不是 `DO UPDATE`：事件行是不可变的，同一个 seq 重写
 * 一遍只会是同一行；`DO NOTHING` 顺带保证「pg 里已经有值」的行不会被一次镜像
 * 把 `eventId` / `version` 覆盖回 NULL / 0。历史漏掉的两列由回填脚本按 seq 补。
 */
export function eventInsertSql(schema: string, count: number): string {
  const columns = EVENT_COLUMNS.map(quote).join(', ')
  const values: string[] = []
  for (let index = 0; index < count; index += 1) {
    const base = index * EVENT_COLUMNS.length
    values.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::jsonb, $${base + 5}, $${base + 6}, $${base + 7})`,
    )
  }
  return `INSERT INTO ${schema}.events(${columns}) VALUES ${values.join(', ')} ON CONFLICT (seq) DO NOTHING`
}

/** 配置补默认值；schema 只认普通标识符，拼进 SQL 前先卡住。 */
export function resolvePgMirrorConfig(config: PgMirrorConfig = {}): ResolvedPgMirror {
  const merged: ResolvedPgMirror = {
    ...DEFAULT_PG_MIRROR,
    ...Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined && value !== '')),
  } as ResolvedPgMirror
  if (!IDENTIFIER.test(merged.schema)) throw new Error(`store.pg.schema 不是合法标识符：'${merged.schema}'`)
  if (!IDENTIFIER.test(merged.passwordKey)) throw new Error(`store.pg.passwordKey 不是合法键名：'${merged.passwordKey}'`)
  return merged
}

/**
 * 从凭据文件里取一个键。只接受 `KEY=VALUE` 行与 `export KEY=VALUE`；
 * 值两端成对的引号会被去掉。报错只说文件与键名，绝不带值。
 */
export function readPassword(file: string, key: string): string {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`读不到凭据文件 ${file}：${error instanceof Error ? error.message : String(error)}`)
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match || match[1] !== key) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value
  }
  throw new Error(`凭据文件 ${file} 里没有键 ${key}`)
}

/** 事件 payload → jsonb 列：解析不了的坏行跳过（游标照常前进）。 */
function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 真实现：node-postgres 连接池。密码只在构造时进内存，不进日志。 */
export class PostgresSink implements PgSink {
  readonly target: string
  private readonly config: ResolvedPgMirror
  private readonly pool: pg.Pool

  constructor(config: ResolvedPgMirror) {
    this.config = config
    this.target = `${config.host}:${config.port}/${config.database}.${config.schema}`
    const password = readPassword(config.passwordFile, config.passwordKey)
    this.pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      application_name: 'dsh-dispatcher-mirror',
    })
    // 池子自己的错误（后端空闲连接被断）不冒泡成 unhandled error；写路径各自会重试。
    this.pool.on('error', () => {})
  }

  async init(): Promise<void> {
    const s = this.config.schema
    const ticketDdl = `CREATE TABLE IF NOT EXISTS ${s}.tickets (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', brief TEXT, state TEXT NOT NULL,
      owner TEXT, "ownerId" TEXT, preset TEXT, "presetSource" TEXT, "presetWhy" TEXT,
      "createdAt" TEXT NOT NULL, "updatedAt" TEXT NOT NULL, "closedAt" TEXT, "statusSince" TEXT,
      dir TEXT, note TEXT, "workerId" TEXT, device TEXT, "workerAlive" INTEGER, "requestId" TEXT,
      publisher TEXT, epoch BIGINT NOT NULL DEFAULT 0, "epochReports" BIGINT NOT NULL DEFAULT 0,
      "epochStartedAt" TEXT, inputs JSONB NOT NULL DEFAULT '[]'::jsonb,
      reports JSONB NOT NULL DEFAULT '[]'::jsonb, seq BIGINT NOT NULL
    )`
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS ${s};
      CREATE TABLE IF NOT EXISTS ${s}.events (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        "ticketId" TEXT NOT NULL DEFAULT '', type TEXT NOT NULL, payload JSONB NOT NULL,
        ts TEXT NOT NULL, "eventId" TEXT, version INTEGER NOT NULL DEFAULT 0,
        durability TEXT NOT NULL DEFAULT 'durable', "idempotencyKey" TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ticket ON ${s}.events("ticketId", seq);
      CREATE INDEX IF NOT EXISTS idx_events_type_seq ON ${s}.events(type, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idem
        ON ${s}.events(type, "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
      ${ticketDdl};
      CREATE INDEX IF NOT EXISTS idx_tickets_state_updated ON ${s}.tickets(state, "updatedAt");
      CREATE TABLE IF NOT EXISTS ${s}.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ${s}.meta(key, value) VALUES ('schema_version', '1') ON CONFLICT (key) DO NOTHING;
      INSERT INTO ${s}.meta(key, value) VALUES ('lastSeq', '0') ON CONFLICT (key) DO NOTHING;
    `)
    // 列清单只用来卡住「库建出来了但少列」：条数对不上就让调用方去跑迁移，不在这里 ALTER。
    const { rows } = await this.pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'tickets'`,
      [s],
    )
    const have = new Set(rows.map((row: { column_name: string }) => row.column_name))
    const missing = TICKET_COLUMNS.filter((column) => !have.has(column))
    if (missing.length > 0) {
      throw new Error(`${this.target} 的 tickets 表缺列：${missing.join(', ')}；先补 schema 再开镜像`)
    }
  }

  async maxSeq(): Promise<number> {
    const { rows } = await this.pool.query(`SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM ${this.config.schema}.events`)
    return Number(rows[0]?.seq ?? 0)
  }

  async write(rows: PgEventRow[], projections: PgProjection[], lastSeq: number): Promise<void> {
    const s = this.config.schema
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (rows.length > 0) {
        const params: unknown[] = []
        for (const row of rows) params.push(row.seq, row.ticketId, row.type, row.payload, row.ts, row.eventId ?? null, row.version ?? 0)
        await client.query(eventInsertSql(s, rows.length), params)
      }
      for (const projection of projections) {
        const columns = TICKET_COLUMNS.map(quote).join(', ')
        const placeholders = TICKET_COLUMNS.map((column) => {
          const index = TICKET_COLUMNS.indexOf(column)
          return column === 'inputs' || column === 'reports' ? `$${index + 1}::jsonb` : `$${index + 1}`
        }).join(', ')
        const updates = TICKET_COLUMNS.filter((column) => column !== 'id')
          .map((column) => `${quote(column)} = excluded.${quote(column)}`)
          .join(', ')
        await client.query(
          `INSERT INTO ${s}.tickets (${columns}) VALUES (${placeholders})
           ON CONFLICT (id) DO UPDATE SET ${updates}`,
          projectionRow(projection.snapshot, projection.seq),
        )
      }
      await client.query(
        `INSERT INTO ${s}.meta(key, value) VALUES ('lastSeq', $1)
         ON CONFLICT (key) DO UPDATE SET value = GREATEST(${s}.meta.value::bigint, excluded.value::bigint)::text`,
        [String(lastSeq)],
      )
      await client.query('COMMIT')
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // 连接可能已经断了：保留原始错误。
      }
      throw error
    } finally {
      client.release()
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

/** 装饰器：读全走 sqlite，写先落 sqlite 再异步镜像到 pg。 */
export class PgMirrorTicketStore implements TicketBackend {
  private readonly source: SqliteTicketStore
  private readonly sink: PgSink
  private readonly log?: (message: string) => void
  private readonly syncMs: number
  private readonly batchSize: number
  private readonly timer: ReturnType<typeof setInterval>
  private running?: Promise<void>
  private pending = false
  private closed = false
  private ready?: Promise<void>
  /** 已经确认写进 pg 的最大 seq；未初始化时 undefined。 */
  private watermark?: number
  private failures = 0
  private nextAttemptAt = 0
  private lastError = ''

  constructor(
    source: SqliteTicketStore,
    sink: PgSink,
    options: { syncMs?: number; batchSize?: number } = {},
    log?: (message: string) => void,
  ) {
    this.source = source
    this.sink = sink
    this.log = log
    this.syncMs = Math.max(100, options.syncMs ?? DEFAULT_PG_MIRROR.syncMs)
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_PG_MIRROR.batchSize)
    this.timer = setInterval(() => this.kick(), this.syncMs)
    // 镜像不该拖住宿主/CLI 退出：只有池里的连接，退出时不要留句柄。
    this.timer.unref?.()
  }

  /** 日志里同时写清主库与镜像落点，排障一眼能看出双写开着。 */
  get location(): string {
    return `${this.source.location} -> pg ${this.sink.target}`
  }

  changed(): boolean {
    return this.source.changed()
  }

  load(): TicketEvent[] {
    return this.source.load()
  }

  append(event: TicketEvent): void {
    this.source.append(event)
    this.kick()
  }

  adoptPublished(snapshot: TicketSnapshot, seq: number): void {
    this.source.adoptPublished?.(snapshot, seq)
    this.kick()
  }

  /** 显式把当前缺口补完；测试与关停用，不等退避。 */
  async drain(): Promise<void> {
    if (this.running) {
      this.pending = true
      try {
        await this.running
      } catch {
        // 失败留给下面这一趟重试。
      }
    }
    await this.flush(true)
  }

  /** 同步关 sqlite 主库 + 尽力最后一次镜像 + 关池；安装器 dispose 用。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    if (this.running) {
      try {
        await this.running
      } catch {
        // 已在 flush 内部记过日志。
      }
    }
    await this.flush(true)
    this.source.close()
    await this.sink.close()
  }

  /** 合并同一时刻的多次写：一次 flush 跑着就只记一个 pending，跑完再补一趟。 */
  private kick(): void {
    if (this.closed) return
    if (this.running) {
      this.pending = true
      return
    }
    this.running = this.flush(false).finally(() => {
      this.running = undefined
      if (this.pending) {
        this.pending = false
        this.kick()
      }
    })
  }

  private async initialise(): Promise<void> {
    await this.sink.init()
    const sinkSeq = await this.sink.maxSeq()
    // 两边取小：pg 落在后面就追，pg 万一比 sqlite 还靠前也不能跳过 sqlite 的新行。
    this.watermark = Math.min(sinkSeq, this.source.lastEventSeq())
  }

  /** 从水位开始按批量写完；失败不抛给调用方，记日志 + 退避重试。 */
  private async flush(force: boolean): Promise<void> {
    if (this.closed && !force) return
    if (!force && Date.now() < this.nextAttemptAt) return
    try {
      if (!this.ready) this.ready = this.initialise()
      await this.ready
      for (;;) {
        const rows = this.source.eventRowsSince(this.watermark ?? 0, this.batchSize)
        if (rows.length === 0) break
        let lastSeq = this.watermark ?? 0
        const valid: PgEventRow[] = []
        for (const row of rows) {
          if (typeof row.seq === 'number' && row.seq > lastSeq) lastSeq = row.seq
          if (parsePayload(row.payload) === undefined) {
            this.log?.(`[dispatcher] pg 镜像：事件 seq ${row.seq} 的 payload 不是 JSON，跳过（票 ${row.ticketId}）`)
            continue
          }
          valid.push(row)
        }
        const lastSeqOf = new Map<string, number>()
        for (const row of valid) {
          if (row.ticketId === '') continue
          lastSeqOf.set(row.ticketId, Math.max(lastSeqOf.get(row.ticketId) ?? 0, row.seq))
        }
        const projections: PgProjection[] = []
        for (const [id, batchSeq] of lastSeqOf) {
          const snapshot = this.source.projection(id)
          if (!snapshot) continue
          // 投影行可能落后（事件由 dsh-events 直写库、投影还没补）：取两者的大者，
          // 反正 snapshot 已经是按 sqlite 全部事件折出来的最新状态。
          projections.push({ snapshot, seq: Math.max(this.source.projectionSeq(id), batchSeq) })
        }
        if (valid.length > 0 || projections.length > 0) await this.sink.write(valid, projections, lastSeq)
        this.watermark = lastSeq
      }
      this.failures = 0
      this.nextAttemptAt = 0
      this.lastError = ''
    } catch (error) {
      this.ready = undefined
      this.failures += 1
      const wait = Math.min(this.syncMs * 2 ** Math.min(this.failures - 1, 5), 30_000)
      this.nextAttemptAt = Date.now() + wait
      const text = error instanceof Error ? error.message : String(error)
      // 同一个错误只报一次，另外每 60 次重试再报一次，避免每秒刷屏。
      if (text !== this.lastError || this.failures % 60 === 0) {
        this.lastError = text
        this.log?.(
          `[dispatcher] pg 镜像写失败（${this.sink.target}，第 ${this.failures} 次，${Math.round(wait / 1000)}s 后重试）：${text}；sqlite 已提交，票台不受影响`,
        )
      }
    }
  }
}

/** 工厂：按配置建一个真 pg 镜像装饰器。 */
export function createPgMirror(
  source: SqliteTicketStore,
  config: PgMirrorConfig,
  log?: (message: string) => void,
): PgMirrorTicketStore {
  const resolved = resolvePgMirrorConfig(config)
  return new PgMirrorTicketStore(
    source,
    new PostgresSink(resolved),
    { syncMs: resolved.syncMs, batchSize: resolved.batchSize },
    log,
  )
}
