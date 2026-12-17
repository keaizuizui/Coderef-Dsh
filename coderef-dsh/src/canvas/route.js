/**
 * 画布清单的 Host 路由：`GET /plugin/coderef/canvases`。
 *
 * 为什么需要一条 HTTP 路由而不是"工具结果写进侧栏"：
 *   - 侧栏是常驻面板，打开时项目里可能已经有几份画布（上一次会话生成的），
 *     而工具只描述"这一次调用的返回"；
 *   - 画布是文件，文件是否存在只有 Host 知道；Client 不能读盘；
 *   - 面板展开/工具结束都要能主动刷新，这需要一条可按需请求的读接口。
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

/** 路由路径（固定，不接受查询参数决定读哪里）。 */
export const CANVAS_ROUTE_PATH = '/plugin/coderef/canvases'

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 生成路由处理函数（便于测试直接调用，不依赖真实 server）。
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {(args: object) => { ok: boolean, dir: string, files: any[], reason?: string }} [options.list]
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createCanvasRouteHandler({ projectRoot, list = listCanvases }) {
  const rootOf = () => (typeof projectRoot === 'function' ? projectRoot() : projectRoot)
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: `只支持 GET，收到 ${method}` }, { Allow: 'GET, HEAD' })
      return
    }
    const root = rootOf()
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
    })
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
 * 在宿主上注册画布清单路由。
 *
 * @param {object} options
 * @param {any} options.ctx 宿主 Context
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {() => { ok: boolean, dir: string, files: any[] }} [options.list]
 * @returns {{ registered: boolean, dispose?: () => void, reason?: string }}
 */
export function registerCanvasRoute({ ctx, projectRoot, log, list }) {
  const webServer = readService(ctx, 'webServer')
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主没有 webServer（CLI/TUI 下没有侧栏，也不需要这条路由）' }
  }
  try {
    const dispose = webServer.register({
      kind: 'exact',
      path: CANVAS_ROUTE_PATH,
      // 默认就是 required；写出来是为了让"必须登录的 Peer 才能读"成为显式契约。
      auth: 'required',
      handler: createCanvasRouteHandler({ projectRoot, ...(list ? { list } : {}) }),
    })
    return { registered: true, dispose: typeof dispose === 'function' ? dispose : undefined }
  } catch (error) {
    log?.warn?.(`coderef-dsh: 画布清单路由注册失败：${String(error?.message ?? error)}`)
    return { registered: false, reason: String(error?.message ?? error) }
  }
}
