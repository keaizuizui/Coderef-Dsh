/**
 * 画布清单的 Host 路由：`GET /plugin/coderef/canvases` 与
 * `GET /plugin/coderef/canvases/events`（SSE）。
 *
 * 为什么需要一条 HTTP 路由而不是"工具结果写进侧栏"：
 *   - 侧栏是常驻面板，打开时项目里可能已经有几份画布（上一次会话生成的），
 *     而工具只描述"这一次调用的返回"；
 *   - 画布是文件，文件是否存在只有 Host 知道；Client 不能读盘；
 *   - 面板展开/工具结束都要能主动刷新，这需要一条可按需请求的读接口。
 *
 * 项目根**按请求解析**：Client 带上当前会话 id，Host 先读
 * `ctx.sessions.get(id).header.cwd`；解析不到再退回插件配置根，并在返回体里
 * 用 `source` / `fallbackReason` 说明依据。只看配置根会让列表在切换工作区后
 * 仍指着旧项目，而且用户看不出这是旧根。
 *
 * 与 `ui-test-env` 的 `/plugin/test-env/marks` 同一类接缝：Host 注册命名路由，
 * Client 同源 fetch。区别是这里只读 `.coderef/canvas/` 下的真实文件，不接受
 * 任何路径参数（避免变成任意文件读取）。
 *
 * 宿主没有 webServer（CLI / TUI）时返回 `{registered:false}`，Client 会如实
 * 显示"读不到画布列表"，而不是"还没有画布"。
 */
import { basename } from 'node:path'

import { readService } from '../skill/host.js'
import { listCanvases } from './manifest.js'
import { createSessionRootResolver } from './session-root.js'
import { createCanvasWatchHub } from './watch-hub.js'

/** 路由路径（固定，不接受查询参数决定读哪里）。 */
export const CANVAS_ROUTE_PATH = '/plugin/coderef/canvases'
/** 变更事件（SSE）：只推"有变化"的信号，不推文件正文。 */
export const CANVAS_EVENTS_PATH = '/plugin/coderef/canvases/events'

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 从请求 URL 里取会话 id。只认查询参数，不从 body/header 猜。
 * @param {any} req
 * @returns {string}
 */
export function sessionIdOf(req) {
  const url = typeof req?.url === 'string' && req.url.length > 0 ? req.url : '/'
  try {
    const parsed = new URL(url, 'http://localhost')
    const value = parsed.searchParams.get('session') ?? ''
    return value.trim()
  } catch {
    return ''
  }
}

/**
 * 解析这次请求该读哪个根。
 *
 * 优先用外部注入的 `sessionRoot`（可测试），否则按 `ctx.sessions` 解析；
 * 两者都没有时退回配置根并标明 `source:'config'`。
 *
 * @param {object} options
 * @param {any} options.req
 * @param {string | (() => string)} options.projectRoot
 * @param {((sessionId: string) => any) | null} [options.sessionRoot]
 * @returns {{ root: string, source: 'session'|'config', sessionId?: string, reason?: string }}
 */
export function resolveRequestRoot({ req, projectRoot, sessionRoot = null }) {
  const sessionId = sessionIdOf(req)
  if (typeof sessionRoot === 'function') {
    try {
      const resolved = sessionRoot(sessionId)
      if (resolved !== null && typeof resolved === 'object' && nonEmpty(resolved.root)) {
        if (resolved.source === 'session') return resolved
        // 解析器已经给了退回原因：保留它，不在这里改写成另一句话。
        return { ...resolved, source: 'config' }
      }
    } catch {
      // 解析器异常：退回配置根，原因下面统一写。
    }
    return {
      root: typeof projectRoot === 'function' ? projectRoot() : projectRoot,
      source: 'config',
      ...(nonEmpty(sessionId) ? { sessionId } : {}),
      reason: '会话根解析失败，已退回插件配置根',
    }
  }
  return {
    root: typeof projectRoot === 'function' ? projectRoot() : projectRoot,
    source: 'config',
    ...(nonEmpty(sessionId) ? { sessionId } : {}),
    reason: '没有会话根解析器，按插件配置根列出',
  }
}

/**
 * 生成路由处理函数（便于测试直接调用，不依赖真实 server）。
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {(args: object) => { ok: boolean, dir: string, files: any[], reason?: string }} [options.list]
 * @param {((sessionId: string) => any) | null} [options.sessionRoot]
 * @param {{ revision: (root: string) => number }} [options.watchHub]
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createCanvasRouteHandler({ projectRoot, list = listCanvases, sessionRoot = null, watchHub = null }) {
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: `只支持 GET，收到 ${method}` }, { Allow: 'GET, HEAD' })
      return
    }
    const resolved = resolveRequestRoot({ req, projectRoot, sessionRoot })
    const root = typeof resolved.root === 'string' ? resolved.root : ''
    if (!nonEmpty(root)) {
      sendJson(res, 500, { ok: false, error: '项目根缺失，读不到画布目录' })
      return
    }
    let result
    try {
      result = list({ projectRoot: root })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `画布目录读取异常：${String(error?.message ?? error)}` })
      return
    }
    if (result?.ok !== true) {
      sendJson(res, 500, { ok: false, error: String(result?.reason ?? '画布目录读取失败') })
      return
    }
    sendJson(res, 200, {
      ok: true,
      project: basename(root),
      dir: result.dir,
      files: result.files,
      source: resolved.source,
      ...(nonEmpty(resolved.sessionId) ? { session: resolved.sessionId } : {}),
      ...(nonEmpty(resolved.reason) ? { fallbackReason: resolved.reason } : {}),
      revision: watchHub === null ? 0 : watchHub.revision(root),
    })
  }
}

/**
 * SSE：有新画布落盘就推一条事件，Client 收到后重读清单。
 *
 * 事件只带 `revision` 与来源，不带文件路径；真正的清单仍走 GET。
 * 心跳用注释行，避免代理把空闲连接掐掉。
 *
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {((sessionId: string) => any) | null} [options.sessionRoot]
 * @param {{ subscribe: (root: string, listener: any) => () => void, revision: (root: string) => number }} options.watchHub
 * @param {number} [options.heartbeatMs]
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createCanvasEventsHandler({
  projectRoot, sessionRoot = null, watchHub, heartbeatMs = 20_000,
}) {
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: `只支持 GET，收到 ${method}` }, { Allow: 'GET' })
      return
    }
    const resolved = resolveRequestRoot({ req, projectRoot, sessionRoot })
    const root = typeof resolved.root === 'string' ? resolved.root : ''
    if (!nonEmpty(root)) {
      sendJson(res, 500, { ok: false, error: '项目根缺失，无法监听画布目录' })
      return
    }

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      if (heartbeat !== null) clearInterval(heartbeat)
      try { unsubscribe() } catch { /* 已关闭 */ }
    }
    let unsubscribe = () => {}
    const heartbeat = setInterval(() => {
      if (closed) return
      try { res.write(': keep-alive\n\n') } catch { cleanup() }
    }, heartbeatMs)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    try {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Connection', 'keep-alive')
      // 告诉 nginx 之类的反向代理不要缓冲：缓冲会让"即时"变成批处理。
      res.setHeader('X-Accel-Buffering', 'no')
      res.write('retry: 2000\n\n')
      res.write(`event: ready\ndata: ${JSON.stringify({
        revision: watchHub.revision(root),
        source: resolved.source,
        ...(nonEmpty(resolved.sessionId) ? { session: resolved.sessionId } : {}),
        ...(nonEmpty(resolved.reason) ? { fallbackReason: resolved.reason } : {}),
      })}\n\n`)
    } catch {
      cleanup()
      return
    }

    unsubscribe = watchHub.subscribe(root, event => {
      if (closed) return
      try {
        res.write(`event: canvas\ndata: ${JSON.stringify({
          revision: event?.revision ?? 0,
          source: resolved.source,
        })}\n\n`)
      } catch {
        cleanup()
      }
    })

    const onClose = () => cleanup()
    if (typeof req?.on === 'function') {
      req.on('close', onClose)
      req.on('aborted', onClose)
    }
    if (typeof res?.on === 'function') res.on('close', onClose)
  }
}

/** 统一 JSON 响应：同源、不缓存（列表随文件变化，缓存会让"刷新"变成假的）。 */
function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  try {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value)
    // HEAD 与 GET 共用同一段写法；HTTP 层会丢弃 HEAD 的正文。
    res.end(text)
  } catch {
    // 连接已断开：没有可回复的对象，也不该让宿主进程报错。
  }
}

/**
 * 在宿主上注册画布清单路由与变更事件路由。
 *
 * @param {object} options
 * @param {any} options.ctx 宿主 Context
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {() => { ok: boolean, dir: string, files: any[] }} [options.list]
 * @param {((sessionId: string) => any) | null} [options.sessionRoot] 覆盖默认的会话根解析
 * @param {any} [options.watchHub] 覆盖默认的监听复用层
 * @returns {{ registered: boolean, dispose?: () => void, reason?: string }}
 */
export function registerCanvasRoute({ ctx, projectRoot, log, list, sessionRoot = undefined, watchHub = undefined }) {
  const webServer = readService(ctx, 'webServer')
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主没有 webServer（CLI/TUI 下没有侧栏，也不需要这条路由）' }
  }
  const hub = watchHub ?? createCanvasWatchHub({ log })
  const resolveRoot = sessionRoot !== undefined && sessionRoot !== null
    ? sessionRoot
    : createSessionRootResolver({ ctx, projectRoot })
  const disposers = []
  try {
    const disposeList = webServer.register({
      kind: 'exact',
      path: CANVAS_ROUTE_PATH,
      // 默认就是 required；写出来是为了让"必须登录的 Peer 才能读"成为显式契约。
      auth: 'required',
      handler: createCanvasRouteHandler({ projectRoot, sessionRoot: resolveRoot, watchHub: hub, ...(list ? { list } : {}) }),
    })
    if (typeof disposeList === 'function') disposers.push(disposeList)
    try {
      const disposeEvents = webServer.register({
        kind: 'exact',
        path: CANVAS_EVENTS_PATH,
        auth: 'required',
        handler: createCanvasEventsHandler({ projectRoot, sessionRoot: resolveRoot, watchHub: hub }),
      })
      if (typeof disposeEvents === 'function') disposers.push(disposeEvents)
    } catch (error) {
      // 事件路由失败不影响清单：侧栏仍有 30 秒轮询兜底。
      log?.debug?.(`coderef-dsh: 画布变更事件路由未注册：${String(error?.message ?? error)}`)
    }
    return {
      registered: true,
      dispose: () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* 已释放 */ }
        }
        if (watchHub === undefined) {
          try { hub.close() } catch { /* 已关闭 */ }
        }
      },
    }
  } catch (error) {
    log?.warn?.(`coderef-dsh: 画布清单路由注册失败：${String(error?.message ?? error)}`)
    if (watchHub === undefined) {
      try { hub.close() } catch { /* 已关闭 */ }
    }
    return { registered: false, reason: String(error?.message ?? error) }
  }
}
