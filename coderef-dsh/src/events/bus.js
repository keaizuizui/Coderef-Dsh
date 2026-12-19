/**
 * 事件出口：把插件自己发生的事变成外部可消费的事实。
 *
 * 为什么要有：插件跑了什么（常驻扫描、审计、治理、梦、外部触发）目前只留在
 * 日志和各自的 jsonl 里，外部程序无法据此反应。「推送闭环」要求有一个稳定的
 * 出口，能把「这里发生了一件事」说出去，而不是让外部去 tail 一堆互不相干的文件。
 *
 * 三条出口，缺一条闭环就断：
 *   1. `<project>/.coderef/dsh/events.jsonl` —— 永远可读的落盘事实，一行一条；
 *   2. `CODEREF_EVENT_WEBHOOK` —— 配了才 POST 同一份 JSON，3 秒超时；
 *   3. 失败重试 —— 投递失败进 `events/pending/`，按 5s/30s/2m/10m/30m 退避，
 *      最多 5 次重试，仍失败进 `events/dead/`，主流程从不等待。
 *
 * 安全默认（宁可投不出去，也不裸奔）：
 *   - 配了 webhook 却没配 `CODEREF_EVENT_WEBHOOK_SECRET` 时**拒绝投递**，
 *     只落盘并 warn 一次；本地调试可显式 `CODEREF_EVENT_WEBHOOK_INSECURE=1`；
 *   - 签名是 HMAC-SHA256 over **原始请求体字节**，请求头
 *     `X-CodeRef-Signature: sha256=<hex>`，消费方必须按原始字节验签；
 *   - 日志永远不回显 webhook 地址与 secret（地址里常带 token）。
 *
 * 关联：每条事件都有 `correlation_id`；`trigger.*` 另带 `trigger_id`；
 * `audit.finished` 另带 `run_id`。这样一次触发引起的所有事实能串成一条链。
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHmac, randomUUID as nodeRandomUUID } from 'node:crypto'

/** 落盘文件名（与 dsh-guard.jsonl / dream-runs.jsonl 同目录）。 */
export const EVENTS_FILE = 'events.jsonl'

/** webhook 超时：3 秒。消费者没接住不能拖住内核调用。 */
export const WEBHOOK_TIMEOUT_MS = 3_000

/** 重试退避：5s / 30s / 2m / 10m / 30m（最多 5 次重试）。 */
export const BACKOFF_MS = Object.freeze([5_000, 30_000, 120_000, 600_000, 1_800_000])

/** 最多重试几次；超过进 dead/，不再重投。 */
export const MAX_ATTEMPTS = BACKOFF_MS.length

/** 续号时最多回看的字节数：events.jsonl 可能已经很大，只读尾部。 */
const TAIL_BYTES = 64 * 1024

/** 待投/死信子目录。 */
const PENDING_DIR = 'events/pending'
const DEAD_DIR = 'events/dead'

/**
 * 对原始请求体做 HMAC-SHA256。
 * @param {string} secret
 * @param {string|Buffer} raw
 * @returns {string} `sha256=<hex>`
 */
export function signPayload(secret, raw) {
  return `sha256=${createHmac('sha256', String(secret)).update(raw).digest('hex')}`
}

/**
 * 定长比较签名，避免把「长度不同」当成普通 false 提前返回。
 * @param {string} expected
 * @param {string} received
 * @returns {boolean}
 */
export function signatureMatches(expected, received) {
  const a = String(expected ?? '')
  const b = String(received ?? '')
  if (a.length === 0 || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * 从已有 events.jsonl 的最后一行取 seq。
 * 读不到、最后一行坏掉都按 0 处理：宁可重号一次，也不能因为一个坏文件让插件起不来。
 * @param {string} file
 * @returns {number}
 */
function resumeSeq(file) {
  let size
  try {
    size = statSync(file).size
  } catch {
    return 0
  }
  if (!Number.isFinite(size) || size <= 0) return 0
  const start = Math.max(0, size - TAIL_BYTES)
  let text = ''
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(size - start)
      readSync(fd, buffer, 0, buffer.length, start)
      text = buffer.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return 0
  }
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const seq = Number(JSON.parse(lines[i])?.seq)
      if (Number.isInteger(seq) && seq >= 0) return seq
    } catch {
      // 尾部可能落在半行上；继续往前找。
    }
  }
  return 0
}

/**
 * 原子写：先写临时文件再 rename，读的人永远看不到半截 JSON。
 * @param {string} file
 * @param {string} text
 */
function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
}

/** 文件名里不允许出现路径分隔与冒号（事件 id 形如 `audit.finished:12`）。 */
function safeName(entry) {
  const id = String(entry?.id ?? 'event').replace(/[^A-Za-z0-9_.-]/g, '_')
  return `${String(entry?.seq ?? 0).padStart(8, '0')}-${id}.json`
}

/**
 * @param {object} options
 * @param {string} options.dir 事件目录（`<project>/.coderef/dsh`）
 * @param {string} [options.webhook] 配了才 POST；未配只落盘
 * @param {string} [options.secret] HMAC 密钥；配了 webhook 才有签名
 * @param {boolean} [options.insecure] 未配 secret 时仍允许投递（本地调试）
 * @param {any} [options.log] 带 warn 的 logger
 * @param {() => number} [options.now] 时钟（测试注入）
 * @param {typeof fetch} [options.fetchImpl] fetch 实现（测试注入）
 * @param {number[]} [options.backoffMs] 退避表（测试注入，默认 5s/30s/2m/10m/30m）
 * @param {() => string} [options.randomUUID] uuid 生成（测试注入）
 * @returns {{
 *   emit: (type: string, payload?: any, meta?: any) => any,
 *   flush: () => Promise<void>,
 *   status: () => any,
 * }}
 */
export function createEventBus({
  dir,
  webhook,
  secret,
  insecure = false,
  log,
  now = () => Date.now(),
  fetchImpl,
  backoffMs = BACKOFF_MS,
  randomUUID = nodeRandomUUID,
} = {}) {
  const logger = log ?? console
  const target = String(dir ?? '')
  const file = join(target, EVENTS_FILE)
  const pendingDir = join(target, PENDING_DIR)
  const deadDir = join(target, DEAD_DIR)
  const hook = typeof webhook === 'string' && webhook.trim().length > 0 ? webhook.trim() : ''
  const key = typeof secret === 'string' && secret.trim().length > 0 ? secret.trim() : ''
  const canSign = key.length > 0
  // 配了地址却没有密钥：默认拒绝投递（只落盘）。这是安全默认，不是故障。
  const deliveryOff = hook.length === 0
  const deliveryRefused = !deliveryOff && !canSign && insecure !== true
  const deliveryOn = !deliveryOff && (canSign || insecure === true)
  const mode = deliveryOff ? 'off' : deliveryRefused ? 'rejected' : canSign ? 'signed' : 'insecure'

  let seq = resumeSeq(file)
  let delivered = 0
  let failed = 0
  let dead = 0
  let retried = 0
  let refused = 0
  /** 在飞的投递；flush() 用，不影响主流程。 */
  const inflight = new Set()
  /** 待重试记录：文件名 → { file, raw, attempts, nextAt, entry }。 */
  const pending = new Map()
  /** 文件名 → timer。 */
  const timers = new Map()
  let warnedRefused = false

  /**
   * 日志里不许出现 webhook 原文或密钥：地址里常带 token。
   * @param {string} text
   * @returns {string}
   */
  function redact(text) {
    let out = String(text)
    if (hook.length > 0) out = out.split(hook).join('<webhook>')
    if (key.length > 0) out = out.split(key).join('<secret>')
    return out
  }

  /**
   * 追加一行。失败只 warn，绝不抛给调用方。
   * @param {any} entry
   */
  function append(entry) {
    try {
      mkdirSync(target, { recursive: true })
      appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`coderef-dsh: 事件落盘失败（${entry?.type ?? '未知'}）：${redact(String(error?.message ?? error))}`)
    }
  }

  /**
   * POST 一份原始 body。3 秒超时；返回是否被消费者接住。
   * @param {string} raw
   * @returns {Promise<boolean>}
   */
  async function post(raw) {
    const doFetch = fetchImpl ?? globalThis.fetch
    if (typeof doFetch !== 'function') return false
    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json' }
    if (canSign) headers['x-coderef-signature'] = signPayload(key, raw)
    const response = await doFetch(hook, {
      method: 'POST',
      headers,
      body: raw,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    return response === null || typeof response !== 'object' ? true : response.ok !== false
  }

  /**
   * 把一条失败记录落盘（原子写），并安排下一次重试。
   * @param {{ raw: string, attempts: number, nextAt: number, entry: any }} record
   */
  function persistPending(record) {
    try {
      mkdirSync(pendingDir, { recursive: true })
      const name = safeName(record.entry)
      const filePath = join(pendingDir, name)
      writeAtomic(filePath, `${JSON.stringify(record)}\n`)
      pending.set(name, { ...record, file: filePath })
      schedule(name)
    } catch (error) {
      logger.warn?.(`coderef-dsh: 事件重试落盘失败（${record.entry?.type ?? '未知'}）：${redact(String(error?.message ?? error))}`)
    }
  }

  /** @param {any} record */
  function toDeadLetter(record) {
    try {
      mkdirSync(deadDir, { recursive: true })
      const name = safeName(record.entry)
      const body = `${JSON.stringify({
        entry: record.entry,
        attempts: record.attempts,
        deadAt: new Date(now()).toISOString(),
        lastError: record.lastError ?? '',
      })}\n`
      writeAtomic(join(deadDir, name), body)
      dead += 1
      logger.warn?.(`coderef-dsh: 事件重试 ${record.attempts} 次仍失败，已进死信（${record.entry?.type ?? '未知'}）`)
    } catch (error) {
      logger.warn?.(`coderef-dsh: 死信落盘失败（${record.entry?.type ?? '未知'}）：${redact(String(error?.message ?? error))}`)
    }
  }

  /** @param {string} name */
  function schedule(name) {
    const record = pending.get(name)
    if (record === undefined) return
    const existing = timers.get(name)
    if (existing !== undefined) clearTimeout(existing)
    const delay = Math.max(0, Number(record.nextAt) - now())
    const timer = setTimeout(() => {
      timers.delete(name)
      void retry(name)
    }, delay)
    // 重试是「稍后再说」，绝不能让宿主因此退不出去。
    timer.unref?.()
    timers.set(name, timer)
  }

  /**
   * 重试一条待投递记录。
   * @param {string} name
   */
  async function retry(name) {
    const record = pending.get(name)
    if (record === undefined) return
    retried += 1
    let ok = false
    let error = ''
    try {
      ok = await post(record.raw)
    } catch (thrown) {
      error = String(thrown?.message ?? thrown)
    }
    if (ok) {
      pending.delete(name)
      try { unlinkSync(record.file) } catch { /* 文件可能已被清掉 */ }
      delivered += 1
      return
    }
    failed += 1
    record.attempts = Number(record.attempts) + 1
    record.lastError = error
    if (record.attempts >= MAX_ATTEMPTS) {
      pending.delete(name)
      try { unlinkSync(record.file) } catch { /* ignore */ }
      toDeadLetter(record)
      return
    }
    const wait = Number(backoffMs[record.attempts - 1] ?? backoffMs[backoffMs.length - 1] ?? 30_000)
    record.nextAt = now() + wait
    persistPending(record)
  }

  /**
   * 首次投递。
   * @param {any} entry
   * @param {string} raw
   */
  async function deliver(entry, raw) {
    let ok = false
    let error = ''
    try {
      ok = await post(raw)
    } catch (thrown) {
      error = String(thrown?.message ?? thrown)
    }
    if (ok) {
      delivered += 1
      return
    }
    failed += 1
    persistPending({
      raw,
      attempts: 1,
      nextAt: now() + Number(backoffMs[0] ?? 5_000),
      lastError: error,
      entry,
    })
  }

  /** 进程重启后接管 pending/ 里没投完的记录。 */
  function resumePending() {
    let names = []
    try {
      names = readdirSync(pendingDir).filter(name => name.endsWith('.json'))
    } catch {
      return
    }
    for (const name of names) {
      try {
        const record = JSON.parse(readFileSync(join(pendingDir, name), 'utf8'))
        if (!record || typeof record.raw !== 'string') continue
        pending.set(name, { ...record, file: join(pendingDir, name) })
        if (Number(record.attempts) >= MAX_ATTEMPTS) {
          pending.delete(name)
          toDeadLetter(record)
          try { unlinkSync(join(pendingDir, name)) } catch { /* ignore */ }
        } else {
          schedule(name)
        }
      } catch {
        // 坏文件不阻塞启动：留在目录里等人看，不重试。
      }
    }
  }

  // 只有投递归我们管时才接管 pending/：webhook 没配或被拒绝时去重投只会把
  // 上一份配置留下的记录硬发到一个不存在的地址，最后全进死信。
  if (deliveryOn) resumePending()

  return {
    /**
     * 记一件事。落盘同步、投递异步，返回值就是写入的那条事件。
     * @param {string} type
     * @param {any} [payload]
     * @param {{ id?: string, correlation_id?: string, trigger_id?: string, run_id?: string }} [meta]
     */
    emit(type, payload = {}, meta = {}) {
      const name = String(type ?? '').trim()
      if (name.length === 0) return null
      seq += 1
      const id = typeof meta?.id === 'string' && meta.id.trim().length > 0
        ? meta.id.trim()
        : `${name}:${seq}`
      const correlation = typeof meta?.correlation_id === 'string' && meta.correlation_id.trim().length > 0
        ? meta.correlation_id.trim()
        : `${name}:${seq}`
      /** @type {any} */
      const entry = {
        ts: new Date(now()).toISOString(),
        seq,
        type: name,
        id,
        correlation_id: correlation,
        payload: payload ?? {},
      }
      if (name.startsWith('trigger.')) {
        entry.trigger_id = typeof meta?.trigger_id === 'string' && meta.trigger_id.length > 0
          ? meta.trigger_id
          : correlation
      }
      if (name === 'audit.finished') {
        entry.run_id = typeof meta?.run_id === 'string' && meta.run_id.length > 0
          ? meta.run_id
          : correlation
      }
      append(entry)

      if (deliveryRefused) {
        refused += 1
        if (!warnedRefused) {
          warnedRefused = true
          logger.warn?.('coderef-dsh: 已配置事件 webhook 但未配置 CODEREF_EVENT_WEBHOOK_SECRET，拒绝投递（仅落盘；本地调试可设 CODEREF_EVENT_WEBHOOK_INSECURE=1）')
        }
        return entry
      }
      if (deliveryOn) {
        const raw = JSON.stringify(entry)
        const task = deliver(entry, raw).finally(() => { inflight.delete(task) })
        inflight.add(task)
      }
      return entry
    },

    /** 等所有在飞投递结束（测试与关停用；主流程不 await）。 */
    async flush() {
      // 重试是异步定时器，flush 只等当前在飞的请求；测试用 flush 后再断言。
      await Promise.allSettled([...inflight])
    },

    status() {
      return {
        seq,
        delivered,
        failed,
        dead,
        retried,
        refused,
        pending: pending.size,
        webhook: mode,
        file,
      }
    },

    /** 仅测试与关停用：清掉重试定时器。 */
    close() {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
  }
}
