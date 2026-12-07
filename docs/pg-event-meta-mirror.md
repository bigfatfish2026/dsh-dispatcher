# pg 镜像 events 漏搬 eventId / version

票 t-mx6wpsng-9owk。日期 2026-12-03。

## 症状与实测

pg `dispatcher.events` 有 `eventId`（TEXT）与 `version`（INTEGER NOT NULL DEFAULT 0）两列，
镜像写进去一直是 NULL / 0。改前实测：

```
sqlite ~/.dsh/dispatcher/tickets.db：28985 行，eventId 无 NULL
pg dispatcher.events：28985 行，eventId NULL 370 行（seq 28616-28985），全部 version=0
两者按 seq 对比：373 行不一致，全部是 pg.eventId=NULL 且 pg.version=0
```

## 漏列原因

1. `src/store/pg.ts` 原 238-241 的 INSERT 只列五列：
   `INSERT INTO s.events(seq, "ticketId", type, payload, ts) VALUES (...) ON CONFLICT (seq) DO NOTHING`
   `PgEventRow`（原 27-33）也只有五字段，两列根本没进参数。
2. `src/store/sqlite.ts` 的 `eventRowsSince`（原 414-417）同样只
   `SELECT seq, ticketId, type, payload, ts FROM events`。
3. 两列的真值由 dsh-events 写：`~/fatfish/plugins/dsh-events/lib/schema.js:88-89`
   建表带 `eventId TEXT` / `version INTEGER NOT NULL DEFAULT 0`，`:12-15` 是对老五列库的
   ALTER 补列清单；`lib/backend-sqlite.js:235` 的 INSERT 带这两列。
   dispatcher 自己 `ensureSchema` 的 events DDL 只有五列，只是宿主没挂 dsh-events 时的兜底
   （`CREATE TABLE IF NOT EXISTS` 不会覆盖已有表），所以不能假定列一定存在。

## 改动

- `src/store/sqlite.ts:127` 新增 `eventMetaColumns()`：`PRAGMA table_info(events)` 探测两列在不在；
  `:285` 构造时存进 `this.eventMeta`；`:434` 的 `eventRowsSince` 按探测结果拼列，
  缺列时给 `NULL AS "eventId"` / `0 AS version`，返回形状加 `eventId: string|null`、`version: number`。
- `src/store/pg.ts:115` `EVENT_COLUMNS` 七列；`:125` `eventInsertSql(schema, count)` 统一生成列清单、
  占位符与冲突子句；`:261` 参数按 `row.eventId ?? null, row.version ?? 0` 压进去。
  冲突保持 `ON CONFLICT (seq) DO NOTHING`：事件行不可变，重复写整行保留，
  不会把 pg 里已有值覆盖回 NULL / 0；历史上漏掉的值由回填脚本补。
- `tests/pg-mirror.test.ts`：FakeSink 改成与 DO NOTHING 同语义（已有 seq 不覆盖），
  加三条用例（两列被带上 / INSERT 文本列清单与冲突子句 / 同 seq 重复写不覆盖）。
- `tests/pg-mirror-live.test.ts`：全量对账 SELECT 加 `"eventId", version` 并逐行断言。
- `scripts/backfill-pg-event-meta.mjs`：一次性回填。

改后 INSERT：

```sql
INSERT INTO dispatcher.events(seq, "ticketId", type, payload, ts, "eventId", version)
VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7), ...
ON CONFLICT (seq) DO NOTHING
```

## 回填

`scripts/backfill-pg-event-meta.mjs`：只读打开 sqlite，按 seq 分批
`UPDATE ... FROM (VALUES ...) WHERE e.seq = v.seq AND (IS DISTINCT FROM ...)`，
只改两列不一致的行；单事务，`--dry-run` 回滚，`--check N` 抽样对照。密码从
`~/pg.env` 按键读，不打印。

```
node scripts/backfill-pg-event-meta.mjs --dry-run --check 3
  scanned=28988 updated=373 dryRun=true
node scripts/backfill-pg-event-meta.mjs --check 5
  scanned=28988 updated=373 dryRun=false      # 第一遍真回填
  scanned=28988 updated=0                      # 第二遍：幂等
  scanned=28994 updated=6                      # 旧进程又写了 6 行，再补
  scanned=28994 updated=0                      # 再跑仍 0
pg 汇总：{"total":28994,"nullid":0}
```

## 测试

```
基线 npm test：Test Files 84 passed | 1 skipped (85)，Tests 1029 passed | 1 skipped (1030)
改后 npm test：Test Files 84 passed | 1 skipped (85)，Tests 1032 passed | 1 skipped (1033)
npx tsc --noEmit：改前 exit 0，改后 exit 0
DSH_PG_LIVE=1 npx vitest run tests/pg-mirror-live.test.ts：
  events=28988 tickets=2352，两列逐行一致（临时 schema dispatcher_verify_3945030，跑完 DROP）
```

## 抽查（回填后，sqlite 对照 pg）

```
seq=28616 sqlite(1c3229e6-ffa0-4ee0-bc34-f4a3188ce9e3, v1) pg(同, v1) 一致
seq=28750 sqlite(6a76f7f3-dab5-4c03-a99c-3a1530893288, v1) pg(同, v1) 一致
seq=28850 sqlite(3e8aa9ea-e176-46ac-ba80-c830d1492940, v1) pg(同, v1) 一致
seq=28950 sqlite(b804ffe3-7041-427b-9496-401502d69521, v1) pg(同, v1) 一致
seq=28988 sqlite(b161f133-592f-46e4-bbe6-54bb86259edf, v1) pg(同, v1) 一致
```

## 重启后主会话要验

1. 跑中的进程仍是旧代码：重启前新事件还会以 NULL/0 落 pg（实测 seq 28989-28994 就是这样，
   已由回填补上）。重启后写一条新事件（任何 dispatch_* 动作），确认新 seq 的
   `"eventId"` 非空、`version=1`。
2. `SELECT COUNT(*) FROM dispatcher.events WHERE "eventId" IS NULL` 应为 0。
3. 若重启前又积了新行，直接再跑一遍 `node scripts/backfill-pg-event-meta.mjs` 即可。

## 边界

只改 pg.ts / sqlite.ts（仅为让镜像读到两列；读路径 `load()` 一行未动）/ 两个 pg 测试 / 新脚本。
没动 profile、没重启服务、没提交；CHANGELOG、README、config.ts 等改动是上一张票留下的，不在本票范围。
