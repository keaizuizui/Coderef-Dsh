/**
 * 只追加的事件日志（event sourcing，6.6.41 / 对标 RAGFlow harness 的 append-only events）。
 *
 * 为什么要有：守卫拒绝、pre-step 的每个「门」都在做判定，但判定只是一瞬间——
 * 事后想复核「上一轮为什么没注入 / 为什么标了证据不足」，只能靠猜。
 * 这里把「判定 + 当时的输入」写成只追加的 JSONL 流水：一条一行、带单调序号与时间、
 * 绝不改写旧行；`replay/replay.js` 可以重放这些判定并比对结果（diff 出行为漂移）。
 *
 * 纪律（6.7.1 review 收紧）：
 *   - 只追加（appendFileSync），不改写、不删除旧行；
 *   - 按天分文件 `events-YYYYMMDD.jsonl`；单文件超过 `maxBytes` 滚到「数值更大的」下一个序号
 *     `events-YYYYMMDD-2.jsonl`、`-3`…（**不是**回头填旧文件）；
 *   - `seq` 是文件内单调递增的整数（从 1 起）；写入前先把「目标文件 + seq」定下来再序列化，
 *     保证返回值与落盘一致；`event` 自带的 `seq`/`ts` 不能覆盖补齐值；
 *   - 取上一个 seq 只读文件**尾部**（不整文件读）；同一目录/日期连续追加走进程内缓存；
 *   - 文件排序按（日期，数值序号，无后缀=1）——`-10` 排在 `-2` 之后，滚动文件排在主文件之后；
 *   - 读的时候坏行跳过并计数，不因一行坏拖垮全部；
 *   - 写失败由调用方决定怎么处理（本模块抛错；接线方包 try/catch，绝不阻断主流程）。
 *   - 单写者假设：多进程并发写同一目录时 `seq` 可能重复（最小版不做文件锁，文档已注明）。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 单个事件文件默认上限（超过就滚到下一个序号文件）。 */
export const DEFAULT_MAX_BYTES = 1024 * 1024
/** 取上次 seq 只读文件尾部这么多字节（不整文件读）。 */
const TAIL_BYTES = 16 * 1024

/** 本地日期 → YYYYMMDD（用于文件名）。 */
function dateStamp(now) {
  const d = new Date(now)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

/**
 * 解析事件文件名：`events-YYYYMMDD.jsonl` / `events-YYYYMMDD-<n>.jsonl`。
 * @param {string} name
 * @returns {{ stamp: string, index: number }|null}
 */
export function parseEventFileName(name) {
  if (typeof name !== 'string') return null
  const m = /^events-(\d{8})(?:-(\d+))?\.jsonl$/.exec(name)
  if (m === null) return null
  const index = m[2] ? Number(m[2]) : 1
  return { stamp: m[1], index: Number.isFinite(index) && index >= 1 ? Math.trunc(index) : 1 }
}

/**
 * 列出 `dir` 下某天（或全部）的事件文件，按（日期，数值序号）升序；无后缀 = 序号 1。
 * @param {string} dir
 * @param {string} [stamp] YYYYMMDD；不传 = 全部
 * @returns {string[]} 绝对路径
 */
export function listEventFiles(dir, stamp = '') {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const items = []
  for (const name of names) {
    const parsed = parseEventFileName(name)
    if (parsed === null) continue
    if (stamp.length > 0 && parsed.stamp !== stamp) continue
    items.push({ name, ...parsed })
  }
  items.sort((a, b) => {
    if (a.stamp !== b.stamp) return a.stamp < b.stamp ? -1 : 1
    return a.index - b.index
  })
  return items.map(item => join(dir, item.name))
}

/**
 * 文件尾部读取（最多 maxBytes 字节）；读不到给空串。
 * @param {string} abs
 * @param {number} [maxBytes]
 */
function readTail(abs, maxBytes = TAIL_BYTES) {
  let fd
  try {
    const info = statSync(abs)
    const size = Number.isFinite(info.size) ? info.size : 0
    if (size === 0) return ''
    const want = Math.min(size, maxBytes)
    fd = openSync(abs, 'r')
    const buf = Buffer.alloc(want)
    const read = readSync(fd, buf, 0, want, size - want)
    return buf.subarray(0, read).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 已关闭 */ }
    }
  }
}

/** 从一段文本里找最后一条带 seq 的可解析记录；找不到返回 null。 */
function seqFromText(text) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      // seq 只认非负整数（-0 / 负数 / 小数都当坏值跳过，避免把序号带歪）。
      if (Number.isInteger(parsed?.seq) && parsed.seq >= 0) return parsed.seq
    } catch { /* 尾部第一行可能是半行，继续往前试 */ }
  }
  return null
}

/**
 * 读文件最后一条可解析事件的 seq；空文件/读不到 → 0。
 * 6.7.3（review 修复）：先只读尾部 16KB；若尾部没有完整记录（例如单条事件本身 >16KB），
 * 再退回整文件读一次找回 seq——**不能**因为尾部没找到就从 1 重启序号。
 */
function lastSeqOf(abs) {
  const tail = readTail(abs)
  if (tail.length > 0) {
    const fromTail = seqFromText(tail)
    if (fromTail !== null) return fromTail
    // 尾部没有完整记录：冷路径，整文件找一次。
    let full = ''
    try {
      full = readFileSync(abs, 'utf8')
    } catch {
      return 0
    }
    const fromFull = seqFromText(full)
    return fromFull === null ? 0 : fromFull
  }
  return 0
}

function safeSize(abs) {
  try {
    const info = statSync(abs)
    return Number.isFinite(info.size) ? info.size : 0
  } catch {
    return 0
  }
}

/** 进程内追加缓存：key = dir\0stamp → { index, file, size, seq }（大小对不上就作废重查）。 */
const appendCache = new Map()

/**
 * 追加一条事件。返回写入的那条事件（含补齐的 `seq` / `ts` / `file`）。
 *
 * 目标文件 = 该日**数值序号最大**的文件；放不下当前这条时新开下一个序号（seq 从 1 起）。
 * 序列化在目标与 seq 确定之后进行，落盘内容与返回值一致；`event` 不能覆盖 `seq`/`ts`。
 *
 * @param {{ dir: string, event: any, now?: number, maxBytes?: number }} options
 * @returns {{ seq: number, ts: number, kind: string, file: string, ...: any }}
 */
export function appendEvent({ dir, event, now = Date.now(), maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof dir !== 'string' || dir.trim().length === 0) throw new Error('事件日志目录缺失')
  if (event === null || typeof event !== 'object' || typeof event.kind !== 'string' || event.kind.length === 0) {
    throw new Error('事件必须带 kind')
  }
  try { mkdirSync(dir, { recursive: true }) } catch { /* 建不出来就在下面 append 时抛错 */ }
  const ts = Number.isFinite(now) ? now : Date.now()
  const stamp = dateStamp(ts)
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : DEFAULT_MAX_BYTES
  const cacheKey = `${dir}\u0000${stamp}`

  /** @type {{ index: number, file: string, size: number, seq: number }|null} */
  let state = appendCache.get(cacheKey) ?? null
  if (state !== null) {
    // 缓存是否仍可信：文件大小必须与上次写完一致（被别人改过/滚动过就重查）。
    try {
      const actual = statSync(state.file)
      if (!Number.isFinite(actual.size) || actual.size !== state.size) state = null
    } catch {
      state = null
    }
  }
  if (state === null) {
    const files = listEventFiles(dir, stamp)
    if (files.length === 0) {
      state = { index: 1, file: join(dir, `events-${stamp}.jsonl`), size: 0, seq: 0 }
    } else {
      const latest = files[files.length - 1]
      const parsed = parseEventFileName(latest.split(/[\\/]/).pop())
      state = {
        index: parsed === null ? 1 : parsed.index,
        file: latest,
        size: safeSize(latest),
        seq: lastSeqOf(latest),
      }
    }
  }

  // 先定「目标文件 + seq」，再序列化（避免滚动后 seq 与落盘不一致）。
  let index = state.index
  let file = state.file
  let baseSize = state.size
  let seq = state.seq + 1
  let record = { ...event, seq, ts }
  let line = `${JSON.stringify(record)}\n`
  let bytes = Buffer.byteLength(line, 'utf8')
  if (baseSize > 0 && baseSize + bytes > limit) {
    index += 1
    file = join(dir, `events-${stamp}-${index}.jsonl`)
    baseSize = 0
    seq = 1
    record = { ...event, seq, ts }
    line = `${JSON.stringify(record)}\n`
    bytes = Buffer.byteLength(line, 'utf8')
  }
  appendFileSync(file, line, 'utf8')
  // 缓存上限 64 条（按 dir+日期）：跨很多天不清理会缓慢涨；超限淘汰最早的一条。
  if (!appendCache.has(cacheKey) && appendCache.size >= 64) {
    const oldest = appendCache.keys().next().value
    appendCache.delete(oldest)
  }
  appendCache.set(cacheKey, { index, file, size: baseSize + bytes, seq })
  return { ...record, file }
}

/**
 * 读一个事件文件：返回合法事件数组与坏行计数（不因坏行抛错）。
 * @param {string} file
 * @returns {{ events: any[], bad: number }}
 */
export function readEventFile(file) {
  let text
  try {
    text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  } catch {
    return { events: [], bad: 0 }
  }
  const events = []
  let bad = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.kind === 'string') events.push(parsed)
      else bad += 1
    } catch {
      bad += 1
    }
  }
  return { events, bad }
}

/**
 * 读多个事件文件（按给定顺序拼接），返回合并后的事件与坏行计数。
 * @param {string[]} files
 */
export function readEventFiles(files) {
  const events = []
  let bad = 0
  for (const file of Array.isArray(files) ? files : []) {
    const r = readEventFile(file)
    events.push(...r.events)
    bad += r.bad
  }
  return { events, bad }
}
