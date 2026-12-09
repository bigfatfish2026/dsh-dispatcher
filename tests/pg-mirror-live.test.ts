/**
 * 真库对账（默认跳过）：把生产票库全量镜像到 pg 的临时 schema，再逐行比对。
 *
 * 只在本机跑、且显式开：
 *   DSH_PG_LIVE=1 npx vitest run tests/pg-mirror-live.test.ts
 *
 * 不动生产 sqlite（只读打开、append 一条都不写），也不动 dispatcher schema：
 * 临时 schema 名为 dispatcher_verify_<pid>，对账完 DROP。密码从 ~/pg.env
 * 读，不进日志、不进断言消息。
 */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { PgMirrorTicketStore, PostgresSink, readPassword, resolvePgMirrorConfig } from '../src/store/pg'
import { SqliteTicketStore } from '../src/store/sqlite'

const LIVE = process.env.DSH_PG_LIVE === '1'
const SOURCE = process.env.DSH_PG_SOURCE_DB ?? join(homedir(), '.dsh', 'dispatcher', 'tickets.db')
/** 默认用临时 schema；显式给 `dispatcher` 就是对生产镜像目标跑增量对账，不 DROP。 */
const SCHEMA = process.env.DSH_PG_SCHEMA ?? `dispatcher_verify_${process.pid}`

describe.skipIf(!LIVE)('pg 镜像真库对账', () => {
  const schema = SCHEMA
  const config = resolvePgMirrorConfig({ schema })
  const password = readPassword(config.passwordFile, config.passwordKey)
  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password,
    max: 2,
  })

  afterAll(async () => {
    if (schema !== 'dispatcher') await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  it('生产票库全量镜像后 events 与 tickets 逐行一致', async () => {
    const source = new SqliteTicketStore(SOURCE)
    const sink = new PostgresSink(config)
    const mirror = new PgMirrorTicketStore(source, sink, { syncMs: 60_000, batchSize: 500 })
    await mirror.drain()

    const expectedRows = source.eventRowsSince(0, 1_000_000)
    const { rows: pgRows } = await pool.query(
      `SELECT seq, "ticketId", type, payload, ts, "eventId", version FROM ${schema}.events ORDER BY seq`,
    )
    expect(pgRows.length).toBe(expectedRows.length)
    expect(pgRows.map((row: { seq: string }) => Number(row.seq))).toEqual(expectedRows.map((row) => row.seq))
    for (let index = 0; index < expectedRows.length; index += 1) {
      const expected = expectedRows[index]!
      const actual = pgRows[index] as {
        ticketId: string
        type: string
        payload: unknown
        ts: string
        eventId: string | null
        version: number
      }
      if (actual.ticketId !== expected.ticketId || actual.type !== expected.type || actual.ts !== expected.ts) {
        throw new Error(`seq ${expected.seq} 元数据不一致`)
      }
      // 这两列就是本票要补的：dsh-events 写进 sqlite 的值必须原样到 pg。
      expect(actual.eventId).toBe(expected.eventId)
      expect(Number(actual.version)).toBe(expected.version)
      expect(actual.payload).toEqual(JSON.parse(expected.payload))
    }

    // 投影表：id / state / seq / updatedAt 全量对齐（快照灌进来的底子 + 本轮追平）。
    const db = new DatabaseSync(SOURCE, { readOnly: true })
    const sqliteTickets = db
      .prepare('SELECT id, state, seq, updatedAt FROM tickets ORDER BY id')
      .all() as { id: string; state: string; seq: number; updatedAt: string }[]
    db.close()
    const { rows: pgTickets } = await pool.query(
      `SELECT id, state, seq, "updatedAt" FROM ${schema}.tickets ORDER BY id`,
    )
    expect(pgTickets.length).toBe(sqliteTickets.length)
    expect(pgTickets.length).toBeGreaterThan(0)
    for (let index = 0; index < sqliteTickets.length; index += 1) {
      const expected = sqliteTickets[index]!
      const actual = pgTickets[index] as { id: string; state: string; seq: string; updatedAt: string }
      expect({ id: actual.id, state: actual.state, seq: Number(actual.seq), updatedAt: actual.updatedAt }).toEqual(expected)
    }

    await mirror.close()
    console.log(
      `[pg-mirror-live] events=${pgRows.length} tickets=${pgTickets.length} source=${SOURCE} target=${config.host}:${config.port}/${config.database}.${schema}`,
    )
  }, 120_000)
})
