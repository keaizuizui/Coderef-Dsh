/**
 * Backend client: the bridge to the CodeRef analysis kernel.
 *
 * The kernel is a Python process that already speaks one JSON-RPC message per
 * line. Nothing about *that* is MCP-specific — it is a pipe protocol — so this
 * client is a small transport, not a protocol implementation. The kernel keeps
 * every handler it had; the plugin only decides when to ask.
 *
 * Two rules learned the hard way:
 *   - stderr must be consumed or the child blocks once its pipe fills;
 *   - a missing runtime degrades to `unavailable`, never to a failed boot.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'

/**
 * D40 帧级诊断（默认关闭）。记录每个 request 的写出/回包/超时，
 * 用来定位「帧从未进入派发」究竟是没写出、还是写出后被丢。
 * 设 CODEREF_CLIENT_DIAG=1 才输出；不影响任何主流程。
 */
const CLIENT_DIAG = process.env.CODEREF_CLIENT_DIAG === '1'
/** D40：单调递增发帧计数，与内核侧 `recv_seq` 成对；差值即丢失点。 */
let sendSeq = 0
const cdiag = (...parts) => {
  if (!CLIENT_DIAG) return
  try { process.stderr.write(`[CLIENT-DIAG +${Date.now() % 1000000}] ${parts.join(' ')}\n`) } catch { /* never affects main flow */ }
}

/** Protocol revision the kernel answers. It writes a single fixed value back. */
const CLIENT_PROTOCOL = '2024-11-05'
const CLIENT_INFO = { name: 'coderef-dsh', version: '6.6.12' }

/**
 * O4：畸形回显里可能夹带内核凭据（api_key/token/secret/authorization/password…）。
 * BAD_RESPONSE 只允许记录这些字段名，且绝不记录字段值——字段名固定、可审查。
 */
const BAD_RESPONSE_KEY_ALLOWLIST = new Set([
  'jsonrpc', 'id', 'method', 'params', 'result', 'error', 'code', 'message', 'data',
])

/**
 * @typedef {object} BackendOptions
 * @property {string} command python executable
 * @property {string[]} args
 * @property {string} cwd kernel checkout, so `-m core.mcp_server` imports
 * @property {Record<string, string>} [env]
 * @property {number} [timeoutMs] per request
 * @property {(line: string) => void} [onStderr] default discards
 * @property {(line: string) => void} [onDegraded] default console.warn
 */

/**
 * Reject a `project_path` that does not exist, before the kernel can turn it
 * into one. Only checked when the argument is actually present: some tools take
 * no path at all.
 * @param {any} args
 * @returns {string | undefined} a reason, or undefined when acceptable
 */
export function rejectBadProjectPath(args) {
  if (args === null || typeof args !== 'object') return undefined
  const target = args.project_path
  if (typeof target !== 'string' || target.length === 0) return undefined
  try {
    if (!existsSync(target)) return `拒绝调用：project_path 不存在（${target}）。内核会把不存在的路径当空项目并写出 .coderef/，因此这里先拦住。`
    if (!statSync(target).isDirectory()) return `拒绝调用：project_path 不是目录（${target}）`
  } catch (error) {
    return `拒绝调用：project_path 无法访问（${target}）：${String(error?.message ?? error)}`
  }
  return undefined
}

/**
 * @param {BackendOptions} options
 */
export function createBackend(options) {
  const timeoutMs = options.timeoutMs ?? 120_000
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
  let child = null
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: any }>} */
  const pending = new Map()
  /**
   * 内核子进程的空闲持有策略（D35/X8）。
   *
   * 三路 pipe stdio 会把 Node 的事件循环 ref 住：用例断言全部打完、汇总行也打了，
   * 进程仍然不退出，run-all 只能记成 TIMEOUT——这时「红项」和「退不出去」长得一样。
   * 反过来，无条件 unref 又会在请求在飞时让 Node 提前退出、把响应丢掉。
   *
   * 所以按需持有：有请求在飞就 ref（进程不会半路死），空闲就 unref（进程能自己退）。
   */
  // review（三路一致）：旧版 activeRequests/holdBusy/holdIdle 只有定义、零调用，
  // D35 声称的「按需持有」从未接进 request 路径。改为从 pending.size 派生状态：
  // 每个 pending.set / pending.delete 之后调一次 syncRef()，不存在计数器漂移
  // （failAll 批量 delete 也不会重复计数）。
  let refState = true
  const syncRef = () => {
    if (child === null) return
    const on = pending.size > 0
    if (on === refState) return
    refState = on
    const method = on ? 'ref' : 'unref'
    try { child[method]?.() } catch { /* 已退出时 ref/unref 会抛，忽略 */ }
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      try { stream?.[method]?.() } catch { /* 同上 */ }
    }
  }
  let nextId = 1
  let ready = false
  let startupError = ''
  let starting = null
  /**
   * The kernel's initialize answer. Protocol identity used to be discarded here,
   * which meant a kernel answering a different revision was indistinguishable
   * from a matching one. Keep it so the handshake can be reported, not assumed.
   * @type {{ serverInfo: any, protocolVersion: string } | null}
   */
  let handshake = null
  /** First visible line explaining a handshake that did not match; '' when it did. */
  let degradationNote = ''

  /**
   * Record a handshake mismatch without failing the start: a kernel that speaks
   * a different revision is still usable for the calls we make, but the model
   * and the operator must be able to see that the pairing is unverified.
   * @param {string} message
   */
  function reportDegradation(message) {
    degradationNote = message
    try {
      if (typeof options.onDegraded === 'function') options.onDegraded(message)
      else console.warn(message)
    } catch {
      // Reporting must never take the kernel down with it.
    }
  }

  /** Force every in-flight request to fail, so a dead child never hangs a turn. */
  function failAll(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
      pending.delete(id)
    }
    syncRef()
  }

  function handleLine(line) {
    const text = line.trim()
    if (text.length === 0) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      // D50：坏应答不能和无应答长得一样。内核日志里偶有非 JSON 行，
      // 但形如 JSON-RPC 应答却解析失败的行必须留痕，否则丢单窗口里
      // 「帧交出去了、没有派发、没有 ORPHAN」就无从分类。
      // O4：原来这里把 text.slice(0, 80) 原样写日志，畸形回显里的凭据会落盘。
      // 只记字段名白名单 + 字节数 + 6 位短哈希：足以定位同一条坏帧，不写任何值。
      if (CLIENT_DIAG && /"jsonrpc"|"result"|"error"/.test(text)) {
        const keys = new Set()
        for (const m of text.matchAll(/"([A-Za-z_][\w-]*)"\s*:/g)) {
          if (BAD_RESPONSE_KEY_ALLOWLIST.has(m[1])) keys.add(m[1])
        }
        const digest = createHash('sha256').update(text).digest('hex').slice(0, 6)
        cdiag('BAD_RESPONSE', `bytes=${Buffer.byteLength(text)}`,
          `sha256=${digest}`, `keys=${[...keys].sort().join(',') || '-'}`)
      }
      return // not ours; the kernel may print unrelated lines
    }
    if (typeof message.id !== 'number') {
      // 解析成功但没有数字 id：可能是通知、也可能是 id 类型漂移的应答。
      cdiag('NO_ID', `keys=${Object.keys(message).slice(0, 6).join(',')}`)
      return
    }
    cdiag('READ', `id=${message.id}`, `pending=${pending.size}`)
    const entry = pending.get(message.id)
    if (entry === undefined) { cdiag('ORPHAN', `id=${message.id}`); return }
    pending.delete(message.id)
    syncRef()
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message ?? 'kernel error'))
    else entry.resolve(message.result)
  }

  function request(method, params, overrideTimeout) {
    return new Promise((resolve, reject) => {
      if (child === null || child.killed) {
        reject(new Error('kernel process is not running'))
        return
      }
      const id = nextId++
      const limit = overrideTimeout ?? timeoutMs
      const timer = setTimeout(() => {
        cdiag('TIMEOUT', `id=${id}`, method, `pending=${pending.size}`)
        pending.delete(id)
        syncRef()
        reject(new Error(`kernel request timed out after ${limit}ms: ${method}`))
      }, limit)
      pending.set(id, { resolve, reject, timer })
      syncRef()
      const seq = ++sendSeq
      cdiag('WRITE', `id=${id}`, method, `limit=${limit}`, `pending=${pending.size}`,
        `send_seq=${seq}`)
      try {
        const frame = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
        const accepted = child.stdin.write(frame)
        cdiag('WROTE', `id=${id}`, `bytes=${Buffer.byteLength(frame)}`,
          `backpressure=${!accepted}`, `send_seq=${seq}`)
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        syncRef()
        reject(/** @type {Error} */ (error))
      }
    })
  }

  function notify(method, params) {
    if (child === null || child.killed) return
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    } catch {
      // A dropped notification only costs a handshake detail.
    }
  }

  async function start() {
    if (ready) return true
    if (starting !== null) return starting

    starting = (async () => {
      try {
        child = spawn(options.command, options.args, {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        startupError = String(/** @type {any} */ (error)?.message ?? error)
        starting = null
        return false
      }

      child.on('error', error => {
        startupError = String(error?.message ?? error)
        failAll(`kernel failed: ${startupError}`)
      })
      child.on('exit', code => {
        failAll(`kernel exited with code ${code}`)
        ready = false
        child = null
      })

      // Drain stderr: an unread pipe fills at ~64KB and deadlocks the child.
      const errLines = createInterface({ input: /** @type {any} */ (child).stderr })
      errLines.on('line', line => options.onStderr?.(line))

      const outLines = createInterface({ input: /** @type {any} */ (child).stdout })
      outLines.on('line', handleLine)

      try {
        const init = await request('initialize', {
          protocolVersion: CLIENT_PROTOCOL,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        })
        handshake = {
          serverInfo: init !== null && typeof init === 'object' ? init.serverInfo ?? null : null,
          protocolVersion: typeof init?.protocolVersion === 'string' ? init.protocolVersion : '',
        }
        if (handshake.protocolVersion === CLIENT_PROTOCOL) {
          degradationNote = ''
        } else {
          const actual = handshake.protocolVersion.length > 0 ? `「${handshake.protocolVersion}」` : '（应答未带 protocolVersion）'
          reportDegradation(
            `coderef-dsh: 内核 initialize 应答的协议版本 ${actual} 与本包声明（${CLIENT_PROTOCOL}）不一致；`
            + '已按内核实际版本继续，但该修订的兼容性未被验证',
          )
        }
        notify('notifications/initialized', {})
        ready = true
        return true
      } catch (error) {
        startupError = String(/** @type {any} */ (error)?.message ?? error)
        try {
          child?.kill()
        } catch {
          // already gone
        }
        child = null
        return false
      } finally {
        starting = null
      }
    })()

    return starting
  }

  return {
    start,

    /** Whether the kernel answered a handshake. */
    get available() {
      return ready
    },

    /** Why the last start attempt failed, for an honest report to the model. */
    get error() {
      return startupError
    },

    /** The kernel's advertised identity, as answered by initialize (null before start). */
    get serverInfo() {
      return handshake === null ? null : handshake.serverInfo
    },

    /** The protocol revision the kernel answered; '' before start or when omitted. */
    get protocolVersion() {
      return handshake === null ? '' : handshake.protocolVersion
    },

    /**
     * A visible note when the answered revision did not match this package's
     * declaration; '' when the pairing is the one we verified.
     */
    get degradation() {
      return degradationNote
    },

    /**
     * Call one kernel tool. Returns the parsed JSON payload the kernel put in the
     * first text block, or the raw text when it is not JSON.
     * @param {string} name
     * @param {Record<string, unknown>} [args]
     * @param {{ timeoutMs?: number }} [options]
     * @returns {Promise<any>}
     */
    async call(name, args = {}, callOptions = {}) {
      // Measured: six kernel tools accept a nonexistent project_path and then
      // *create* .coderef/ and cache/kg/ inside it. Refusing here keeps a wrong
      // path from materialising directories on the user's disk.
      const pathError = rejectBadProjectPath(args)
      if (pathError !== undefined) throw new Error(pathError)

      if (!ready && !(await start())) {
        throw new Error(`kernel unavailable: ${startupError || 'not started'}`)
      }
      const result = await request('tools/call', { name, arguments: args }, callOptions.timeoutMs)
      const blocks = Array.isArray(result?.content) ? result.content : []
      const text = blocks.find(b => b?.type === 'text')?.text
      if (typeof text !== 'string') return result
      try {
        return JSON.parse(text)
      } catch {
        return text
      }
    },

    /**
     * The kernel's advertised tool names, for diagnostics and for calling hidden
     * handlers by name (the kernel keeps every handler available under any profile).
     * @returns {Promise<string[]>}
     */
    async list() {
      if (!ready && !(await start())) return []
      const result = await request('tools/list', {}, 30_000)
      return Array.isArray(result?.tools) ? result.tools.map(t => t.name) : []
    },

    /** Stop the kernel. Safe to call more than once. */
    close() {
      failAll('kernel closed')
      ready = false
      try {
        child?.stdin.end()
        child?.kill()
      } catch {
        // already gone
      }
      child = null
    },
  }
}
