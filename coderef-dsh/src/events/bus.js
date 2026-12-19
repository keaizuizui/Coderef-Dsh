/**
 * 事件出口：把插件自己发生的事变成外部可消费的事实。
 *
 * 为什么要有：插件跑了什么（常驻扫描、审计、治理、梦、外部触发）目前只留在
 * 日志和各自的 jsonl 里，外部程序无法据此反应。「推送闭环」要求有一个稳定的
 * 出口，能把「这里发生了一件事」说出去，而不是让外部去 tail 一堆互不相干的文件。
 *
 * 两条出口，一条都不能少：
 *   1. `<project>/.coderef/dsh/events.jsonl` —— 永远可读的落盘事实，字段固定
 *      `{ts, seq, type, id, payload}`，一行一条，按 seq 单调递增；
 *   2. `CODEREF_EVENT_WEBHOOK` —— 配了才 POST 同一份 JSON，3 秒超时。
 *
 * 纪律：
 *   - 事件出口本身**永不抛错**。一个写不进去的事件不值得打断审计或一轮对话，
 *     失败只 warn 一行；warn 里不回显 webhook 地址（它常常自带 token）。
 *   - `seq` 跨进程连续：启动时从已有文件最后一行续号，否则外部按 seq 排序会错。
 *   - 默认关闭：未设 `CODEREF_EVENTS=1` 且未设 webhook 时，调用方不构造本模块。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { openSync, readSync, closeSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 落盘文件名（与 dsh-guard.jsonl / dream-runs.jsonl 同目录）。 */
export const EVENTS_FILE = 'events.jsonl'

/** webhook 超时：3 秒。消费者没接住不能拖住内核调用。 */
export const WEBHOOK_TIMEOUT_MS = 3_000

/** 续号时最多回看的字节数：events.jsonl 可能已经很大，只读尾部。 */
const TAIL_BYTES = 64 * 1024

/**
 * 从已有 events.jsonl 的最后一行取 seq。
 *
 * 读不到、最后一行坏掉都按 0 处理：宁可重号一次，也不能因为一个坏文件
 * 让插件起不来。
 *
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
 * @param {object} options
 * @param {string} options.dir 事件目录（`<project>/.coderef/dsh`）
 * @param {string} [options.webhook] 配了才 POST；未配只落盘
 * @param {any} [options.log] 带 warn 的 logger
 * @param {() => number} [options.now] 时钟（测试注入）
 * @param {typeof fetch} [options.fetchImpl] fetch 实现（测试注入）
 * @returns {{
 *   emit: (type: string, payload?: any, meta?: { id?: string }) => any,
 *   flush: () => Promise<void>,
 *   status: () => { seq: number, delivered: number, failed: number, webhook: string, file: string },
 * }}
 */
export function createEventBus({ dir, webhook, log, now = () => Date.now(), fetchImpl } = {}) {
  const logger = log ?? console
  const target = String(dir ?? '')
  const file = join(target, EVENTS_FILE)
  const hook = typeof webhook === 'string' && webhook.trim().length > 0 ? webhook.trim() : ''
  let seq = resumeSeq(file)
  let delivered = 0
  let failed = 0
  /** 在飞的投递；flush() 用，不影响主流程。 */
  const inflight = new Set()

  /**
   * 日志里不许出现 webhook 原文：地址里常带 token。
   * @param {string} text
   * @returns {string}
   */
  function redact(text) {
    return hook.length > 0 ? text.split(hook).join('<webhook>') : text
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
   * POST 一份事件。3 秒超时；失败只计一笔并 warn 一行，不重试、不回显地址。
   * @param {any} entry
   * @returns {Promise<void>}
   */
  async function post(entry) {
    const doFetch = fetchImpl ?? globalThis.fetch
    if (hook.length === 0 || typeof doFetch !== 'function') return
    try {
      const response = await doFetch(hook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      })
      if (response !== null && typeof response === 'object' && response.ok === false) {
        failed += 1
        logger.warn?.(`coderef-dsh: 事件投递失败（${entry?.type ?? '未知'}，HTTP ${response.status}）`)
        return
      }
      delivered += 1
    } catch (error) {
      failed += 1
      logger.warn?.(`coderef-dsh: 事件投递失败（${entry?.type ?? '未知'}）：${redact(String(error?.message ?? error))}`)
    }
  }

  return {
    /**
     * 记一件事。落盘同步、投递异步，返回值就是写入的那条事件。
     * @param {string} type
     * @param {any} [payload]
     * @param {{ id?: string }} [meta]
     */
    emit(type, payload = {}, meta = {}) {
      const name = String(type ?? '').trim()
      if (name.length === 0) return null
      seq += 1
      const id = typeof meta?.id === 'string' && meta.id.trim().length > 0
        ? meta.id.trim()
        : `${name}:${seq}`
      const entry = {
        ts: new Date(now()).toISOString(),
        seq,
        type: name,
        id,
        payload: payload ?? {},
      }
      append(entry)
      if (hook.length > 0) {
        const task = post(entry).finally(() => { inflight.delete(task) })
        inflight.add(task)
      }
      return entry
    },

    /** 等所有在飞投递结束（测试与关停用；主流程不 await）。 */
    async flush() {
      await Promise.allSettled([...inflight])
    },

    status() {
      return {
        seq,
        delivered,
        failed,
        webhook: hook.length > 0 ? 'configured' : 'off',
        file,
      }
    },
  }
}
