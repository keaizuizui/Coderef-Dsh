/**
 * Persistent denial log: the in-memory trace records *what* was refused, but
 * never persists it (see observation/trace.js). This module is the durable
 * projection needed for cross-session judgement: a refusal, or a guard that
 * threw and was allowed through, must leave a record the next session can read.
 *
 * Writes are synchronous and best-effort. A full disk or a read-only directory
 * must never turn into a refused tool call: the caller only gets a warning.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** File name next to the kernel's own `.coderef/audit_log/*.jsonl`. */
const FILE_NAME = 'dsh-guard.jsonl'

/** Only these two kinds are ever written; anything else is a caller bug. */
const KINDS = new Set(['guard_denial', 'guard_error'])

/**
 * @param {object} [options]
 * @param {string} [options.dir] directory that holds `dsh-guard.jsonl`
 * @param {any} [options.log] logger with an optional `warn` method
 * @returns {{
 *   record: (kind: 'guard_denial'|'guard_error', event: any) => void,
 *   read: (options?: { since?: string|number|Date, kind?: string }) => any[],
 *   close: () => void,
 * }}
 */
export function createDenialLog({ dir, log } = {}) {
  const logger = log ?? console
  const file = join(String(dir ?? '.'), FILE_NAME)

  /**
   * Append one JSON line, swallowing I/O failures after a warning.
   * @param {Record<string, any>} entry
   */
  function append(entry) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`coderef-dsh: guard denial log write failed: ${String(error?.message ?? error)}`)
    }
  }

  return {
    /**
     * Record one guard outcome.
     * @param {'guard_denial'|'guard_error'} kind
     * @param {any} event
     */
    record(kind, event = {}) {
      if (!KINDS.has(kind)) {
        logger.warn?.(`coderef-dsh: guard denial log ignored unknown kind: ${String(kind)}`)
        return
      }
      append({
        ts: typeof event?.ts === 'string' && event.ts.length > 0 ? event.ts : new Date().toISOString(),
        session: String(event?.session ?? 'global'),
        // 角色只记录调用方（index.js）给出的映射结果：未映射就是 unmapped。
        // 这里绝不读工具参数里的 role 自述——日志是判定结果，不是调用方声明。
        // 低层直连 record() 且未提供角色时保持旧 8 字段结构，不凭空编角色。
        ...(event?.role === undefined ? {} : { role: String(event.role) }),
        turn: event?.turn ?? null,
        rule_id: String(event?.rule_id ?? event?.ruleId ?? ''),
        tool: String(event?.tool ?? ''),
        kind,
        intent_id: String(event?.intent_id ?? event?.intentId ?? ''),
        reason: String(event?.reason ?? ''),
        // 路径是 guard 判定时已知的事实（来自工具静态参数），不是推断出来的
        // trace_id 语义。只有调用方显式给出才落盘：低层直连 record() 的旧调用
        // 保持 8/9 字段结构，旧记录也不会被回填。shell 命令没有静态路径时
        // 调用方传入空串，消费者用 typeof entry.path === 'string' 判断即可。
        ...(event?.path === undefined ? {} : { path: String(event.path) }),
      })
    },

    /**
     * Read structured records. A missing file is an empty history, not an error.
     * @param {{ since?: string|number|Date, kind?: string }} [options]
     * @returns {Array<Record<string, any>>}
     */
    read({ since, kind } = {}) {
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.warn?.(`coderef-dsh: guard denial log read failed: ${String(error?.message ?? error)}`)
        }
        return []
      }
      /** @type {Array<Record<string, any>>} */
      const records = []
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue
        try {
          records.push(JSON.parse(line))
        } catch {
          // A torn last line must not hide the complete records before it.
        }
      }
      const sinceMs = since === undefined || since === null
        ? null
        : (since instanceof Date ? since.getTime() : (typeof since === 'number' ? since : Date.parse(String(since))))
      return records.filter(record => {
        if (kind !== undefined && kind !== null && record.kind !== kind) return false
        if (sinceMs !== null && Number.isFinite(sinceMs)) {
          const ts = Date.parse(String(record.ts ?? ''))
          if (!Number.isFinite(ts) || ts < sinceMs) return false
        }
        return true
      })
    },

    // Writes are synchronous; there is no handle to drain. The method exists so
    // callers can use the same lifecycle shape as other observation producers.
    close() {},
  }
}
