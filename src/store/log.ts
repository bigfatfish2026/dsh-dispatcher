/**
 * 票日志的读写层：backend + 内存投影 + 订阅 + 写入。
 *
 * 一行 fs 都没有：事件从 `TicketBackend` 来、往 `TicketBackend` 写（`store/backend.ts`
 * 定契约，`store/jsonl.ts` 是现在唯一的实现）。折叠规则全在 `reducer.ts`，
 * 这里只负责「什么时候折、折完广播什么」。
 */
import { JsonlTicketStore } from './jsonl'
import { applyEvent } from './reducer'
import { isKindedEvent, kindOf, legacyKindOf } from './events'
import type { TicketBackend } from './backend'
import type { TicketEventPublisher } from './bus'
import type { EntryKind, TicketBroadcast, TicketEntry, TicketEvent, TicketSnapshot, TicketStatus } from './events'

/** dsh-events 的 EV-002：payload 超限（注册的类型上限）。只认码，不认文案。 */
const EV_SCHEMA = 'EV-002'

export function newTicketId(now: Date = new Date()): string {
  const stamp = now.getTime().toString(36)
  const salt = Math.random().toString(36).slice(2, 6)
  return `t-${stamp}-${salt}`
}

export function newEntryId(now: Date = new Date()): string {
  return `e-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 票的稳定顺序：排队序号 `seq` 升序，没有 seq 的老票退回 createdAt 升序、再按
 * id 兜底。
 *
 * seq 是开票时发的单调序号（见 `TicketLog.nextSeq`），同一毫秒开的三张票也分得
 * 出先后——老实现只比 createdAt，同一毫秒就退化成按 id 字典序，FIFO 跟着抖。
 *
 * 两边都有 seq 才按 seq 比；只要有一边没有（早期版本的老票，或手写的
 * fixture）就按 createdAt / id 比，老票之间的相对位置一个字节都不变。实机上
 * 老票全都早于 seq 上线，两种比法给出的先后一致。
 *
 * createdAt 是 `toISOString()` 出来的定长 ISO 串，裸 `<` 比字节和比时间同义；
 * 换掉 `localeCompare` 是因为它走 ICU，457 张票一次排序实测 49µs，
 * 巡检每 10 秒跑一轮不值当。
 */
export function byQueueOrder(a: TicketSnapshot, b: TicketSnapshot): number {
  if (typeof a.seq === 'number' && typeof b.seq === 'number' && a.seq !== b.seq) {
    return a.seq - b.seq
  }
  if (a.createdAt < b.createdAt) return -1
  if (a.createdAt > b.createdAt) return 1
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

export class TicketLog {
  /** 事件从哪儿来、往哪儿写；所有读写都走它，这个文件里没有一行 fs。 */
  private readonly backend: TicketBackend
  /** Called after every append that is not internal; see `quietly`. */
  private readonly emit?: (event: TicketBroadcast) => void
  /**
   * dsh-events 在时走 publish，不在时是 undefined、走 `backend.append`。
   * 这个字段一设，事件就不再由本进程 INSERT；投影仍由本进程补（见 commit）。
   * 传了 `probe` 时由 commit 每次刷新，不在这里定终身。
   */
  private publisher?: TicketEventPublisher
  /**
   * commit 时的服务探测器。拿到发布器就用，拿不到就回直写；「取不到」不缓存，
   * 因为 dsh-events 可能比 dispatcher 晚 apply（loader 并发，行序不保证）。
   */
  private readonly probe?: () => TicketEventPublisher | undefined
  /** 后端自己的日志口；投影补写失败时报一声，不影响票的写。 */
  private readonly log?: (message: string) => void

  /**
   * 内存投影：ticketId → 折好的快照。list()/get() 从这儿读，不再每次整份重读
   * 日志、重新 fold。启动时（第一次 refresh）全量 fold 一次，之后 commit 只折叠
   * 刚写进去的那一行。
   */
  private state = new Map<string, TicketSnapshot>()
  private loaded = false
  /** 内部写入（巡检自己的重开、投递记账）不许再广播，否则事件自激。 */
  private quiet = 0
  /** 每次 commit 落定后的旁路回调（快照文件挂这儿）；失败不许影响票的写。 */
  private readonly committed = new Set<() => void>()

  /**
   * `source` 给路径就按 jsonl 打开（测试和工具都这么用），给一个 TicketBackend
   * 实例就用它。传后端时 `log` 这一栏没用：坏行由后端自己报。
   */
  constructor(
    source: string | TicketBackend,
    log?: (message: string) => void,
    emit?: (event: TicketBroadcast) => void,
    publisher?: TicketEventPublisher,
    probe?: () => TicketEventPublisher | undefined,
  ) {
    this.backend = typeof source === 'string' ? new JsonlTicketStore(source, log) : source
    this.emit = emit
    this.publisher = publisher
    this.probe = probe
    this.log = log
  }

  /**
   * 每次 commit 探一次 dsh-events。探到就换发布器；服务没了就清缓存回直写。
   * 缓存的是「服务对象 → 发布器」的映射，由 probe 自己维护；这里只保证
   * 不把「暂时没有服务」记成永久结论。
   */
  private resolvePublisher(): TicketEventPublisher | undefined {
    if (!this.probe) return this.publisher
    const probed = this.probe()
    this.publisher = probed
    return probed
  }

  /** 这份日志在哪儿：jsonl 就是文件路径，别的后端是它自己的地址。 */
  get location(): string {
    return this.backend.location
  }

  /**
   * 卸载兜底：丢掉内存投影、旁路订阅和加载标记，让旧实例不再随长驻对象存活。
   *
   * 幂等；后端句柄（sqlite 连接等）由安装器另行关闭，这里不碰 backend。
   * 不清 emitter / publisher：它们由构造方持有，下次装载会拿到全新的 TicketLog。
   */
  dispose(): void {
    this.state = new Map()
    this.committed.clear()
    this.loaded = false
  }

  /**
   * 读之前的兜底：只问后端一次「变了吗」，没变就直接用投影。变了（别的进程
   * 追加、有人手改了文件、日志被截断）才整份重放一次——不是每次都重新折叠。
   */
  private refresh(): void {
    if (this.loaded && !this.backend.changed()) return
    const state = new Map<string, TicketSnapshot>()
    for (const event of this.backend.load()) applyEvent(state, event)
    this.state = state
    this.loaded = true
  }

  list(): TicketSnapshot[] {
    this.refresh()
    return [...this.state.values()].sort(byQueueOrder)
  }

  /**
   * 下一张票的排队序号：日志里现有最大 seq + 1。
   *
   * 在投影上现算，不另存游标：重启后第一次读日志就把老票的 seq 折回来了，接着
   * 最大值往下数，绝不会从 1 重来。老票没有 seq，不参与取最大值。
   */
  private nextSeq(): number {
    let max = 0
    for (const ticket of this.state.values()) {
      if (typeof ticket.seq === 'number' && ticket.seq > max) max = ticket.seq
    }
    return max + 1
  }

  /**
   * 开票那一行补一个排队序号。
   *
   * 只认「建票行」：带 kind 的是 `published`，不带 kind 的是 `TicketLog.open()`
   * 写的 早期版本那种老形状（`goal` + `status: open`，线上形状一个字节
   * 不改，seq 只是多一栏）。调用方已经给了 seq（重放、fixture）的原样保留；
   * 别的事件一个字节都不动。
   */
  private withSeq(event: TicketEvent): TicketEvent {
    if (typeof (event as { seq?: unknown }).seq === 'number') return event
    if (isKindedEvent(event)) {
      return event.kind === 'published' ? { ...event, seq: this.nextSeq() } : event
    }
    return legacyKindOf(event) === 'open' ? { ...event, seq: this.nextSeq() } : event
  }

  get(id: string): TicketSnapshot | undefined {
    this.refresh()
    return this.state.get(id)
  }

  /**
   * 每次 `commit` 落定后调一次（投影已折好、广播已发）。只读旁路用：桌面快照
   * 文件据此在票变化后立刻重写。回调抛错在这儿被吞掉——票已经写进日志了，
   * 不能因为一份展示用的文件把 `dispatch_open` 弄失败；由挂回调的人自己记日志。
   */
  onCommitted(listener: () => void): () => void {
    this.committed.add(listener)
    return () => {
      this.committed.delete(listener)
    }
  }

  /**
   * Run `work` without broadcasting what it appends. Sweep and the ticket
   * handlers write to the log themselves (reopen, markDelivered); announcing
   * those would wake the very listener that asked for the write. Nested calls
   * are fine: the counter only reaches zero once, on the outermost return.
   */
  quietly<T>(work: () => T): T {
    this.quiet += 1
    try {
      return work()
    } finally {
      this.quiet -= 1
    }
  }

  /**
   * 唯一写入口：一条事件追加进后端，折进投影，没被 `quietly` 压住就广播。
   *
   * 串行化不在这里：同一时刻的写由调用方（`src/index.ts` 的 `ticketQueue`）
   * 排队，这一层保持同步——`open()` / `update()` 这些方法今天就是同步返回新
   * 快照的，搬进来变成异步会把调用点全改一遍，P1 不许。
   */
  commit(raw: TicketEvent): void {
    // 先对齐一次投影：日志要是被外部改过，这一条必须折在最新状态上。
    this.refresh()
    // 开票那一行在这里补排队序号：所有开票路径（`open()`、`publishTicket`）都
    // 只经过这一个写入口，序号进事件、也就进了日志，重放拿得回来。
    const event = this.withSeq(raw)
    // 原子追加归后端管（jsonl 是一次 O_APPEND 的 writeSync），这里只折刚写的
    // 这一行，不重读整份日志。
    //
    // 有 dsh-events 时事件由它落库（publish），本进程只补投影；没有时照老路
    // 由后端 append。两条路都同步，调用点的回执形状不变。
    const publisher = this.resolvePublisher()
    if (publisher) {
      let seq: number | undefined
      try {
        seq = publisher.publish(event)
      } catch (error) {
        if ((error as { code?: unknown }).code !== EV_SCHEMA) throw error
        // 超大事件不能因为总线限制就丢：dsh-events 在落库前校验并拒收，这条
        // 退回原来的直写，票和报告都保住；其它错误照旧往上抛。
        const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
        this.log?.(
          `[dispatcher] 票 ${event.id} 的事件 ${bytes} 字节超过 dsh-events 上限，这条退回直写：${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        this.backend.append(event)
        applyEvent(this.state, event)
        this.loaded = true
      }
      if (seq !== undefined) {
        applyEvent(this.state, event)
        this.loaded = true
        this.adopt(event, seq)
      }
    } else {
      this.backend.append(event)
      applyEvent(this.state, event)
      this.loaded = true
    }
    if (this.emit && this.quiet === 0) {
      this.emit({ id: event.id, at: event.at, kind: kindOf(event) })
    }
    // 旁路回调放在最后：投影已经折好，回调里读到的是这一条写下的状态。
    for (const listener of [...this.committed]) {
      try {
        listener()
      } catch {
        // 见 onCommitted 的注释：票写成功就是成功，展示层的错不该回滚它。
      }
    }
  }

  /** publisher 路径的投影补写；后端不支持就当场报错，别静默丢投影。 */
  private adopt(event: TicketEvent, seq: number): void {
    const adopt = this.backend.adoptPublished
    if (!adopt) {
      throw new Error(`后端 ${this.backend.location} 没有 adoptPublished，不能走 publish 路径`)
    }
    const snapshot = this.state.get(event.id)
    if (!snapshot) return
    adopt.call(this.backend, snapshot, seq)
  }

  open(goal: string, dir?: string, brief?: string): TicketSnapshot {
    const now = new Date()
    const id = newTicketId(now)
    // An empty brief is not written at all: absent and empty should read the
    // same, and leaving it out keeps the log line as short as it used to be.
    const trimmed = brief?.trim()
    this.commit({ id, at: now.toISOString(), goal, status: 'open', dir, ...(trimmed ? { brief: trimmed } : {}) })
    return this.get(id)!
  }

  update(
    id: string,
    patch: { status?: TicketStatus; note?: string; owner?: string; ownerId?: string; dir?: string },
  ): TicketSnapshot {
    const existing = this.get(id)
    if (!existing) throw new Error(`unknown ticket: ${id}`)
    this.commit({ id, at: new Date().toISOString(), ...patch })
    return this.get(id)!
  }

  /** Queue one more message for the worker; it is delivered later, not now. */
  appendInput(id: string, text: string): { ticket: TicketSnapshot; entry: TicketEntry } {
    if (!this.get(id)) throw new Error(`unknown ticket: ${id}`)
    const now = new Date()
    const entry = newEntryId(now)
    this.commit({ id, at: now.toISOString(), input: { id: entry, text } })
    return { ticket: this.get(id)!, entry: { id: entry, at: now.toISOString(), text, delivered: false } }
  }

  /** Record one report from a worker; the main session reads it later. */
  appendReport(id: string, text: string): { ticket: TicketSnapshot; entry: TicketEntry } {
    if (!this.get(id)) throw new Error(`unknown ticket: ${id}`)
    const now = new Date()
    const entry = newEntryId(now)
    this.commit({ id, at: now.toISOString(), report: { id: entry, text } })
    return { ticket: this.get(id)!, entry: { id: entry, at: now.toISOString(), text, delivered: false } }
  }

  /** Record that one queued entry reached its reader. */
  markDelivered(id: string, kind: EntryKind, entryId: string): TicketSnapshot {
    if (!this.get(id)) throw new Error(`unknown ticket: ${id}`)
    this.commit({ id, at: new Date().toISOString(), delivered: { kind, id: entryId } })
    return this.get(id)!
  }
}
