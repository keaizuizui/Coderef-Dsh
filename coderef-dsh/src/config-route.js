/**
 * 左侧配置页的 Host HTTP 接缝：
 *   GET  /plugin/coderef/config —— 读当前生效的两个策略开关；
 *   POST /plugin/coderef/config —— 保存并立即生效（写入 <projectRoot>/.coderef/settings.json）。
 *
 * 采用与画布清单路由同一套接缝：webServer.register(exact, auth:'required')，
 * Client 同源 fetch。不接受路径参数，不接受未声明键；只由已登录的人侧页面触发。
 *
 * 纯 Node，不 import 任何 @deepseek-ai/*（L0-0005）。
 */
import { resolveRequestRoot } from './canvas/route.js'
import { createSessionRootResolver } from './canvas/session-root.js'
import { EDITABLE_KEYS, readSettings, writeSettings } from './config-store.js'
import { readService } from './skill/host.js'

export const CONFIG_ROUTE_PATH = '/plugin/coderef/config'
const MAX_BODY_BYTES = 8192

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  try {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value)
    res.end(text)
  } catch { /* 连接已断开 */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('配置请求过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 生成路由 handler；runtime 是 index.js 里的可变策略对象，POST 成功后原地更新。 */
export function createConfigRouteHandler({ projectRoot, sessionRoot = null, runtime = null, fs } = {}) {
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, { ok: false, error: `只支持 GET / POST，收到 ${method}` }, { Allow: 'GET, POST' })
      return
    }
    const resolved = resolveRequestRoot({ req, projectRoot, sessionRoot })
    const root = typeof resolved.root === 'string' && resolved.root.trim().length > 0 ? resolved.root : ''
    if (!root) {
      sendJson(res, 500, { ok: false, error: '项目根缺失，无法读写配置' })
      return
    }
    if (method === 'GET') {
      const current = readSettings(root, fs ? { fs } : undefined)
      sendJson(res, 200, {
        ok: true,
        config: { confirm: current.confirm, auditAuto: current.auditAuto, hiddenStates: current.hiddenStates },
        source: current.source,
        warnings: current.warnings,
        editable: [...EDITABLE_KEYS],
        ...(resolved.source ? { rootSource: resolved.source } : {}),
      })
      return
    }
    let patch
    try {
      const raw = await readBody(req)
      patch = JSON.parse(raw)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `配置请求无法解析：${String(error?.message ?? error)}` })
      return
    }
    try {
      const saved = writeSettings(root, patch, fs ? { fs } : undefined)
      if (runtime && typeof runtime === 'object') {
        runtime.confirm = saved.confirm
        runtime.auditAuto = saved.auditAuto
      }
      sendJson(res, 200, {
        ok: true,
        config: { confirm: saved.confirm, auditAuto: saved.auditAuto, hiddenStates: saved.hiddenStates },
        source: saved.source,
        warnings: saved.warnings,
        saved: true,
      })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

/** 在宿主注册配置路由；宿主没有 webServer（CLI/TUI）时如实返回 registered:false。 */
export function registerConfigRoute({ ctx, projectRoot, log, runtime, sessionRoot = undefined, fs } = {}) {
  const webServer = readService(ctx, 'webServer')
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主没有 webServer（CLI/TUI 下没有左侧配置页）' }
  }
  const resolveRoot = sessionRoot !== undefined && sessionRoot !== null
    ? sessionRoot
    : createSessionRootResolver({ ctx, projectRoot })
  try {
    const dispose = webServer.register({
      kind: 'exact',
      path: CONFIG_ROUTE_PATH,
      auth: 'required',
      handler: createConfigRouteHandler({ projectRoot, sessionRoot: resolveRoot, runtime, fs }),
    })
    return typeof dispose === 'function' ? { registered: true, dispose } : { registered: true }
  } catch (error) {
    log?.warn?.(`coderef-dsh: 配置路由注册失败：${String(error?.message ?? error)}`)
    return { registered: false, reason: String(error?.message ?? error) }
  }
}
