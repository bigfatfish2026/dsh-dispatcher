#!/usr/bin/env node
/**
 * 一次性回填：把 sqlite `events` 的 `eventId` / `version` 按 seq 补进 pg 镜像。
 *
 * 起因：pg 镜像此前只搬 seq/ticketId/type/payload/ts 五列，dsh-events 写进
 * sqlite 的 eventId / version 没跟过去，pg 侧一直是 NULL / 0。
 *
 * 可重跑：只 UPDATE 两列与源库不一致的行（`IS DISTINCT FROM`），跑第二遍
 * updated=0。不碰 payload / ticketId / type / ts，也不 DELETE 任何行。
 *
 * 用法（在插件目录下）：
 *   node scripts/backfill-pg-event-meta.mjs                # 真回填
 *   node scripts/backfill-pg-event-meta.mjs --dry-run      # 走一遍再回滚
 *   node scripts/backfill-pg-event-meta.mjs --check 5      # 回填后打 5 条对照
 *
 * 密码只从凭据文件按键取，不进日志、不进输出。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'

const DEFAULTS = {
  db: join(homedir(), '.dsh', 'dispatcher', 'tickets.db'),
  host: '127.0.0.1',
  port: 5433,
  database: 'dsh',
  user: 'postgres',
  schema: 'dispatcher',
  passwordFile: join(homedir(), 'pg.env'),
  passwordKey: 'POSTGRES_PASSWORD',
  batch: 1000,
  check: 5,
}

const args = new Map()
const flags = new Set()
const argv = process.argv.slice(2)
for (let index = 0; index < argv.length; index += 1) {
  const raw = argv[index]
  if (!raw.startsWith('--')) continue
  const body = raw.slice(2)
  const eq = body.indexOf('=')
  if (eq !== -1) {
    args.set(body.slice(0, eq), body.slice(eq + 1))
    continue
  }
  const next = argv[index + 1]
  if (next !== undefined && !next.startsWith('--')) {
    args.set(body, next)
    index += 1
  } else {
    flags.add(body)
  }
}

const option = (key) =>
  args.get(key) ?? args.get(key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)) ?? DEFAULTS[key]
const batchSize = Math.max(1, Number(option('batch')))
const checkCount = Math.max(0, Number(option('check')))
const dryRun = flags.has('dry-run')
const onlyRange = args.has('from') || args.has('to')
const fromSeq = Number(option('from') ?? 0)
const toSeq = args.has('to') ? Number(args.get('to')) : Number.MAX_SAFE_INTEGER

/** 从凭据文件按 KEY=VALUE 取一个值；报错只说文件与键名，绝不带值。 */
function readPassword(file, key) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`读不到凭据文件 ${file}：${error instanceof Error ? error.message : String(error)}`)
  }
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match || match[1] !== key) continue
    return match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  throw new Error(`凭据文件 ${file} 里没有键 ${key}`)
}

function openSource(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  const columns = new Set(db.prepare('PRAGMA table_info(events)').all().map((row) => row.name))
  for (const column of ['eventId', 'version']) {
    if (!columns.has(column)) throw new Error(`源库 ${file} 的 events 表没有 ${column} 列，没有可回填的东西`)
  }
  return db
}

/** 按 seq 分批回填；返回 { scanned, updated }。 */
async function backfill(client, source) {
  const schema = option('schema')
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'events'`,
    [schema],
  )
  const have = new Set(rows.map((row) => row.column_name))
  for (const column of ['eventId', 'version']) {
    if (!have.has(column)) throw new Error(`pg ${schema}.events 缺 ${column} 列，先补 schema 再回填`)
  }

  const select = source.prepare(
    `SELECT seq, eventId, version FROM events WHERE seq > ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?`,
  )
  let cursor = 0
  let scanned = 0
  let updated = 0
  for (;;) {
    const rowsToSend = select.all(cursor, fromSeq, toSeq, batchSize)
    if (rowsToSend.length === 0) break
    const values = []
    const params = []
    for (const row of rowsToSend) {
      const base = params.length
      values.push(`($${base + 1}::bigint, $${base + 2}::text, $${base + 3}::int)`)
      params.push(String(row.seq), row.eventId ?? null, Number(row.version ?? 0))
    }
    const result = await client.query(
      `UPDATE ${schema}.events AS e
          SET "eventId" = v."eventId", version = v.version
         FROM (VALUES ${values.join(', ')}) AS v(seq, "eventId", version)
        WHERE e.seq = v.seq
          AND (e."eventId" IS DISTINCT FROM v."eventId" OR e.version IS DISTINCT FROM v.version)`,
      params,
    )
    scanned += rowsToSend.length
    updated += result.rowCount ?? 0
    cursor = Number(rowsToSend[rowsToSend.length - 1].seq)
  }
  return { scanned, updated }
}

/** 打 N 条 sqlite 与 pg 的两列对照；返回不一致条数。 */
async function check(client, source, count) {
  if (count === 0) return 0
  const schema = option('schema')
  const sample = source
    .prepare('SELECT seq, eventId, version FROM events ORDER BY seq DESC LIMIT ?')
    .all(count)
  let mismatched = 0
  console.log(`[backfill] 抽查 ${sample.length} 条（sqlite 最新，对照 pg）`)
  for (const row of sample.reverse()) {
    const { rows } = await client.query(`SELECT "eventId", version FROM ${schema}.events WHERE seq = $1`, [
      String(row.seq),
    ])
    const actual = rows[0]
    const same =
      actual !== undefined &&
      actual.eventId === (row.eventId ?? null) &&
      Number(actual.version) === Number(row.version ?? 0)
    if (!same) mismatched += 1
    const pgText =
      actual === undefined ? '缺行' : `eventId=${actual.eventId ?? 'NULL'}, version=${actual.version}`
    console.log(
      `  seq=${row.seq} sqlite(eventId=${row.eventId ?? 'NULL'}, version=${row.version}) pg(${pgText}) ${
        same ? '一致' : '不一致'
      }`,
    )
  }
  return mismatched
}

async function main() {
  const source = openSource(option('db'))
  const config = {
    host: option('host'),
    port: Number(option('port')),
    database: option('database'),
    user: option('user'),
    schema: option('schema'),
  }
  const password = readPassword(option('passwordFile'), option('passwordKey'))
  const pool = new pg.Pool({ ...config, password, max: 2 })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { scanned, updated } = await backfill(client, source)
    if (dryRun) await client.query('ROLLBACK')
    else await client.query('COMMIT')
    console.log(
      `[backfill] source=${option('db')} target=${config.host}:${config.port}/${config.database}.${config.schema} ` +
        `scanned=${scanned} updated=${updated} dryRun=${dryRun}` +
        (onlyRange ? ` range=[${fromSeq}, ${toSeq}]` : ''),
    )
    const mismatched = await check(client, source, checkCount)
    if (mismatched > 0 && !dryRun) process.exitCode = 1
  } finally {
    client.release()
    await pool.end()
    source.close()
  }
}

main().catch((error) => {
  console.error(`[backfill] 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
