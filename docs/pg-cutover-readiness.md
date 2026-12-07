# 读路径能否切到 pg：2026-12-03 实测

取证时间 2026-12-03 09:48–09:55（北京）。pg 容器 `pg` 起于 2026-12-02T11:05:26Z（19:05），dsh-qqbot 重启于 19:51:54→19:52:14（停 20s，镜像恢复后按游标补齐，seq 无缺口）；pg 回灌段是 1..28615（带 eventId），镜像接管写入从 seq 28616（19:09:09）起，到取证时约 14.7h。
配置：`~/.dsh/profiles/qqbot/cordis.patch.yml:747-757`，`store.pg.enabled=true`，host 127.0.0.1:5433，database dsh，schema dispatcher，syncMs 1000，batchSize 200（密码只给 passwordFile/passwordKey 键名，未读值）。

原始输出：`/tmp/pg-cutover/`（sqlite-counts、pg-counts、seq-sqlite、seq-pg、watermark、journal、docker、sample-compare）。

## 1. 两侧对量

```
sqlite3 ~/.dsh/dispatcher/tickets.db \
  "select 'events_max_count', max(seq), count(*) from events; select 'tickets_count', count(*) from tickets; select 'events_ts_range', min(ts), max(ts) from events;"
events_max_count|28962|28962
tickets_count|2350
events_ts_range|2026-11-01T05:45:11.843Z|2026-12-03T01:48:11.972Z

docker exec pg psql -U postgres -d dsh -At -c "select 'events_max_count', max(seq), count(*) from dispatcher.events; select 'tickets_count', count(*) from dispatcher.tickets; select 'events_ts_range', min(ts), max(ts) from dispatcher.events; select 'lastSeq', value from dispatcher.meta where key='lastSeq';"
events_max_count|28962|28962
tickets_count|2350
events_ts_range|2026-11-01T05:45:11.843Z|2026-12-03T01:48:11.972Z
lastSeq|28962
```

| 项 | sqlite | pg |
|---|---|---|
| max(seq) | 28962 | 28962 |
| count(events) | 28962 | 28962 |
| count(tickets) | 2350 | 2350 |
| events ts 末尾 | 2026-12-03T01:48:11.972Z | 同 |

收尾复核 09:57:35（双写仍在跑，数字已涨）：两侧都是 `max(seq)=28967, count(events)=28967`，`count(tickets)=2350`，双向 seq 差仍 0/0。

## 2. 双向 seq 差集

跨引擎不能直接 EXCEPT：两侧各导出 seq 列表后 `comm`。

```
sqlite3 tickets.db "select seq from events order by seq;" > /tmp/pg-cutover/seq-sqlite.txt   # 28962 行
docker exec pg psql ... -At -c "select seq from dispatcher.events order by seq;" > /tmp/pg-cutover/seq-pg.txt  # 28962 行
comm -23 s.n p.n | wc -l   # 内层（sqlite 有 pg 没有）
0
comm -13 s.n p.n | wc -l   # 外层（pg 有 sqlite 没有）
0
```

sqlite 侧 `count(*)=count(distinct seq)=max(seq)=28962`，seq 1..28962 连续无洞；pg 侧同样 28962 行、max(seq)=28962。

## 3. 水位与延迟

`/tmp/pg-cutover/sampler.sh` 每 5s 采样两侧 max(seq)，落后时按 200ms 轮询到追平，跑 330s，结果 `/tmp/pg-cutover/watermark.txt`（64 个点，09:49:12.347 → 09:54:37.809）：

- 首测 09:49:12.347：sqlite 28962 / pg 28962，差 0
- 5 分 25 秒后 09:54:37.809：sqlite 28963 / pg 28963，差 0（期间只有本票一次 dispatch_touch 推进 1 个 seq），差值没有扩大
- 64 个采样点 lag 全是 0，没有一次进入 200ms 轮询分支，即没有出现补写停顿

新事件镜像延迟：`dispatch_touch` 产生 seq 28963，ts `2026-12-03T01:50:17.332Z`；采样点 09:50:14.116 两侧 28962，下一点 09:50:19.279 两侧 28963，lag 0 → 延迟 ≤ 1.95s，与 syncMs=1000ms 吻合。

另一组正好 5 分钟的两点（`/tmp/pg-cutover/wm2.txt`）：09:52:09 两侧 28963/28963，09:57:09 两侧 28963/28963，差 0。

## 4. 日志（journalctl）

```
journalctl --user -u dsh-qqbot --since '14 hours ago' --no-pager | wc -l        # 1253 行
journalctl --user -u dsh-qqbot --since '14 hours ago' --no-pager | grep -iE 'pg|postgres|mirror|ECONNREFUSED|ECONNRESET' | wc -l   # 0 行
```

0 命中：既没有 `pg 镜像写失败` 也没有 ECONN*。窗口内 1233 行是 `[dispatcher] pruned N sections for hidden tools` 噪音；镜像只在失败时打日志（`src/store/pg.ts:436-441`，同错只报一次、每 60 次重试再报），所以 0 行 = 14h 内没有失败重试。

## 5. pg 容器

```
docker inspect pg --format '{{.State.Status}} | mem=...'
running | mem=805306368 | memswap=1610612736 | restart=unless-stopped | started=2026-12-02T11:05:26.718Z | restarts=0
docker stats --no-stream pg
pg  0.04%  288.3MiB / 768MiB  37.53%  2.07GB / 1.19GB  254MB / 2.47GB  6
docker logs pg --since 14h 2>&1 | grep -icE 'ERROR|FATAL|PANIC'
5
```

5 条都不是镜像写的：16:11:18 UTC `invalid byte sequence ... 0x00`、16:24:07 `person_plays` 外键、17:06:37 `FATAL: password authentication failed for user "julia"`、01:39:46 `column "ticketid" does not exist`、01:43:09 `syntax error at or near "table"`（语句是 `select table, cursor from memory.mirror_state`，是别的探路查询，不涉及 dispatcher schema）。无 PANIC、无 checkpoint 异常。

## 6. 数据完整性抽样

除了票面要的 3 个 id（t-mx6vuv1i-la1c、t-mx6veelw-05xx、t-mx6u9djp-vut9，26 列逐列等于），顺手做了全表比对：`/tmp/pg-cutover/compare_all.py` 用 sqlite 只读连接与 `row_to_json` 各取全表，jsons 归一化（jsonb 键序、epoch 为 BIGINT）后逐列比对：

```
sqlite rows=2350 pg rows=2350
仅 sqlite 有: 0 []
仅 pg 有: 0 []
列值不一致的票: 0
```

tickets 投影 2350/2350、26 列全等，包括 inputs/reports 两个 JSONB。

事件表列级差异（不在票面 6 项内，但影响切读）：镜像只写 5 列（`src/store/pg.ts:238`），pg 的 `eventId`/`version` 恒为默认值：

```
pg: null_eventId|347|28616|28962   with_eventId|28615|1|28615
sqlite: eventId 全表非空；version 0|5760, 1|23202
pg:     version 0|6107, 1|22855     # 差值 347 正好是镜像写入的那些
```

即 seq 28616..28962 这 347 行在 pg 里 `eventId` 为 NULL、`version` 记 0（sqlite 是 1）。回灌段 1..28615 带 eventId。

## 7. 结论

**能切，读路径可以指向 pg**：tickets 投影 2350/2350 全等、events 28962/28962 双向差 0、14h 无镜像失败、容器 restarts=0 且无相关报错、稳态 lag 0（延迟上限约 1s 定时器 + 1.95s 实测）。

风险，按严重度：

1. **pg.events 缺 `eventId`（347 行）与 `version`**：镜像只插 seq/ticketId/type/payload/ts。当前 dispatcher 代码没有地方读 eventId（`src/store/bus.ts:56` 只是定义），所以不影响票台自身；但切读后任何要审计 id 的消费方拿不到。要补就改 `pg.ts:238` 的列清单并回灌 28616..28962。
2. **读的是最终一致副本**：写先落 sqlite，1s 定时 flush（`pg.ts:310`），失败退避最长 30s（`:433`）。切读后「写后立刻读」可能读到上一版，凡是强一致假设要保留 sqlite 或加 drain。
3. **容器 768MiB 上限**，现用 288.3MiB（37.53%）。events 已 2.47GB block I/O 量，继续增长会顶到上限；切读后 pg 从「可有可无」变「不能挂」，内存上限要重新评。
4. **切读要动代码，不是拨开关**：`PgMirrorTicketStore` 的 `load()`/`changed()` 直接转给 sqlite（`src/store/pg.ts:320-326`），pg 侧只实现了 `init/maxSeq/write/close`，没有任何从 pg 读投影或事件的实现。要让读走 pg，得新写一个读后端（或在这个装饰器里加读分支），再动 `src/store/backend.ts:121` 的装配。sqlite 仍是唯一事实源，写路径不用改，回切成本低。
