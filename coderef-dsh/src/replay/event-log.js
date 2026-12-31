/**
 * 只追加的事件日志（event sourcing，6.6.41 / 对标 RAGFlow harness 的 append-only events）。
 *
 * 为什么要有：守卫拒绝、pre-step 的每个「门」都在做判定，但判定只是一瞬间——
 * 事后想复核「上一轮为什么没注入 / 为什么标了证据不足」，只能靠猜。
 * 这里把「判定 + 当时的输入」写成只追加的 JSONL 流水：一条一行、带单调序号与时间、
 * 绝不改写旧行；`replay/replay.js` 可以重放这些判定并比对结果（diff 出行为漂移）。
 *
 * 纪律：
 *   - 只追加（appendFileSync），不改写、不删除旧行；
 *   - 按天分文件 `events-YYYYMMDD.jsonl`；单文件超过 `maxBytes` 自动滚到 `-2`、`-3`…；
 *   - `seq` 是文件内单调递增的整数（从 1 起）；读的时候坏行跳过并计数，不因一行坏拖垮全部；
 *   - 写失败由调用方决定怎么处理（本模块抛错；接线方包 try/catch，绝不阻断主流程）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 单个事件文件默认上限（超过就滚到下一个序号文件）。 */
export const DEFAULT_MAX_BYTES = 1024 * 1024

/** 本地日期 → YYYYMMDD（用于文件名）。 */
function dateStamp(now) {
  const d = new Date(now)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

/**
 * 列出 `dir` 下某天（或全部）的事件文件（按名字排序：日期 + 滚动序号）。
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
  const re = stamp.length > 0
    ? new RegExp(`^events-${stamp}(?:-(\\d+))?\\.jsonl$`)
    : /^events-\d{8}(?:-\d+)?\.jsonl$/
  return names.filter(name => re.test(name)).sort().map(name => join(dir, name))
}

/**
 * 追加一条事件。返回写入的那条事件（含补齐的 `ts` / `seq` / `file`）。
 *
 * @param {{ dir: string, event: any, now?: number, maxBytes?: number }} options
 * @returns {{ seq: number, ts: number, kind: string, ...: any }}
 */
export function appendEvent({ dir, event, now = Date.now(), maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof dir !== 'string' || dir.trim().length === 0) throw new Error('事件日志目录缺失')
  if (event === null || typeof event !== 'object' || typeof event.kind !== 'string' || event.kind.length === 0) {
    throw new Error('事件必须带 kind')
  }
  // 目录不存在就建（`.coderef/audit_log` 往往是第一次有事件才出现）。
  try { mkdirSync(dir, { recursive: true }) } catch { /* 建不出来就在下面 append 时抛错 */ }
  const stamp = dateStamp(now)
  const base = `events-${stamp}`
  // 找当前要写的文件：先找已有同日前缀的最大滚动序号；若当前文件已满就换下一个序号。
  let current = null
  let lastSeq = 0
  let index = 1
  const re = new RegExp(`^${base}(?:-(\\d+))?\\.jsonl$`)
  const existing = listEventFiles(dir, stamp).map(abs => {
    const name = abs.split(/[\\/]/).pop()
    const m = re.exec(name)
    return { abs, index: m && m[1] ? Number(m[1]) : 1, size: safeSize(abs) }
  }).sort((a, b) => a.index - b.index)
  for (const f of existing) {
    const candidate = { ...f, lastSeq: lastSeqOf(f.abs) }
    if (candidate.size < maxBytes) {
      current = candidate
      lastSeq = candidate.lastSeq
      index = candidate.index
      break
    }
    index = candidate.index + 1
  }
  if (current === null) {
    // 没有同日的可用文件，或已有文件都满了：按算出的下一个序号开新文件。
    current = { abs: join(dir, index === 1 ? `${base}.jsonl` : `${base}-${index}.jsonl`), index, size: 0, lastSeq: 0 }
    lastSeq = 0
  }
  const record = { seq: lastSeq + 1, ts: Number.isFinite(now) ? now : Date.now(), ...event }
  const line = `${JSON.stringify(record)}\n`
  if (current.size > 0 && current.size + Buffer.byteLength(line, 'utf8') > maxBytes) {
    // 当前文件装不下这一行：滚到下一个序号文件，序号从 1 重新数。
    index = current.index + 1
    const nextAbs = join(dir, `${base}-${index}.jsonl`)
    current = { abs: nextAbs, index, size: 0, lastSeq: 0 }
    record.seq = 1
  }
  appendFileSync(current.abs, line, 'utf8')
  return { ...record, file: current.abs }
}

function safeSize(abs) {
  try {
    const info = statSync(abs)
    return Number.isFinite(info.size) ? info.size : 0
  } catch {
    return 0
  }
}

/** 读文件最后一行里的 seq；读不到/坏行 → 0。 */
function lastSeqOf(abs) {
  try {
    const text = readFileSync(abs, 'utf8').trimEnd()
    if (text.length === 0) return 0
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i])
        if (Number.isFinite(parsed?.seq)) return Math.trunc(parsed.seq)
      } catch { /* 试上一行 */ }
    }
    return 0
  } catch {
    return 0
  }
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
