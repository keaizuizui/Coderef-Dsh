/**
 * 可选 HTTP 触发端点：把「写一张触发卡文件」换成一次带 Bearer 的 POST。
 *
 * 为什么还要文件入口：HTTP 只在 WSL/本机监听 127.0.0.1 时好用，跨沙箱、容器、
 * CI 场景仍然要靠共享目录里的文件。两条入口共用同一个串行队列与同一个去重表。
 *
 * 安全边界（默认关闭，且拒绝不安全配置）：
 *   - 只绑 127.0.0.1：`CODEREF_TRIGGER_HTTP` 的 host 必须是 127.0.0.1，否则不启动；
 *   - 必须配 `CODEREF_TRIGGER_TOKEN`：没配就不启动，绝不裸奔；
 *   - `Authorization: Bearer <token>` 定长比较；缺/错一律 401，不执行；
 *   - 请求体上限 64 KB，JSON 不合法或字段不对一律 400；
 *   - 队列满返回 429（并记 trigger.rejected），不是静默丢弃。
 */
import { createServer } from 'node:http'

/** 唯一路径。 */
export const TRIGGER_HTTP_PATH = '/trigger'

/** 请求体上限：触发卡只有几个字段，64 KB 已经非常宽松。 */
export const MAX_BODY_BYTES = 64 * 1024

/**
 * 解析 `127.0.0.1:<port>`。host 不符或端口非法都返回 null（调用方如实不启动）。
 * @param {string} spec
 * @returns {{ host: string, port: number } | null}
 */
export function parseTriggerHttp(spec) {
  const text = String(spec ?? '').trim()
  if (text.length === 0) return null
  const index = text.lastIndexOf(':')
  if (index <= 0) return null
  const host = text.slice(0, index).trim()
  const port = Number(text.slice(index + 1))
  if (host !== '127.0.0.1') return null
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/**
 * 定长比较，避免按前缀提前返回。
 * @param {string} expected @param {string} received
 */
function safeEqual(expected, received) {
  const a = String(expected ?? '')
  const b = String(received ?? '')
  if (a.length === 0 || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * @param {object} options
 * @param {any} options.watch createTriggerWatch 的返回值（提供 submit）
 * @param {string} [options.token] Bearer token；空则不启动
 * @param {string} [options.spec] `127.0.0.1:<port>`
 * @param {any} [options.log]
 * @returns {any}
 */
export function createTriggerHttp({ watch, token, spec, log } = {}) {
  const logger = log ?? console
  const key = typeof token === 'string' ? token.trim() : ''
  const parsed = parseTriggerHttp(spec)
  let server = null
  let started = false
  let rejectedAuth = 0
  let rejectedBody = 0
  let accepted = 0

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {number} code
   * @param {any} body
   */
  function respond(req, res, code, body) {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  function handle(req, res) {
    if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== TRIGGER_HTTP_PATH) {
      respond(req, res, 404, { ok: false, error: 'not found' })
      return
    }
    const header = String(req.headers.authorization ?? '')
    const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : ''
    if (!safeEqual(key, given)) {
      rejectedAuth += 1
      respond(req, res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    let size = 0
    let raw = ''
    let closed = false
    req.setEncoding('utf8')
    req.on('data', chunk => {
      if (closed) return
      size += Buffer.byteLength(chunk)
      if (size > MAX_BODY_BYTES) {
        closed = true
        rejectedBody += 1
        respond(req, res, 400, { ok: false, error: 'body too large' })
        req.destroy()
        return
      }
      raw += chunk
    })
    req.on('end', () => {
      if (closed) return
      let card
      try {
        card = JSON.parse(raw)
      } catch {
        rejectedBody += 1
        respond(req, res, 400, { ok: false, error: 'invalid json' })
        return
      }
      const result = watch?.submit?.(card, { source: 'http' })
      if (result === undefined) {
        respond(req, res, 400, { ok: false, error: 'trigger queue unavailable' })
        return
      }
      if (result.ok !== true) {
        rejectedBody += 1
        respond(req, res, result.code ?? 400, { ok: false, error: result.reason ?? 'rejected' })
        return
      }
      accepted += 1
      respond(req, res, 202, { ok: true, trigger_id: result.trigger_id, duplicate: result.duplicate === true })
    })
  }

  return {
    /**
     * 启动。配置不安全或端口占用都如实返回 started:false，不抛。
     * @returns {{ started: boolean, port: number, reason?: string }}
     */
    start() {
      if (started) return { started, port: parsed?.port ?? 0 }
      if (parsed === null) {
        logger.warn?.('coderef-dsh: CODEREF_TRIGGER_HTTP 必须是 127.0.0.1:<port>，HTTP 触发端点未启动')
        return { started: false, port: 0, reason: '非法监听地址（只允许 127.0.0.1）' }
      }
      if (key.length === 0) {
        logger.warn?.('coderef-dsh: 未配置 CODEREF_TRIGGER_TOKEN，HTTP 触发端点未启动（不允许无鉴权端点）')
        return { started: false, port: parsed.port, reason: '缺少 CODEREF_TRIGGER_TOKEN' }
      }
      try {
        server = createServer(handle)
        server.on('error', error => {
          logger.warn?.(`coderef-dsh: HTTP 触发端点错误：${String(error?.message ?? error)}`)
        })
        server.listen(parsed.port, parsed.host)
        started = true
        logger.info?.(`coderef-dsh: HTTP 触发端点已开（http://${parsed.host}:${parsed.port}${TRIGGER_HTTP_PATH}，Bearer 鉴权）`)
        return { started: true, port: parsed.port }
      } catch (error) {
        logger.warn?.(`coderef-dsh: HTTP 触发端点启动失败：${String(error?.message ?? error)}`)
        return { started: false, port: parsed.port, reason: String(error?.message ?? error) }
      }
    },
    close() {
      if (server !== null) {
        // 压掉 keep-alive 连接，否则 close() 会一直等它们，宿主退不出去。
        server.closeAllConnections?.()
        server.close()
      }
      server = null
      started = false
    },
    status() {
      return { started, port: parsed?.port ?? 0, accepted, rejectedAuth, rejectedBody }
    },
  }
}
