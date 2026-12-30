/**
 * 「成果清单」的 Host 路由：`GET /plugin/coderef/artifacts`。
 *
 * 背景：项目里已经落盘很多有价值的产物（人话报告、审计发现、Wiki、画布、架构
 * 与知识图谱、操作记忆与梦、意图规则、治理台账），但用户平时看不到它们在哪、
 * 有没有生成。前端新增的「成果」页签只通过这一条只读接口拿清单；文件是否
 * 存在只有 Host 知道，Client 不能读盘。
 *
 * 契约（冻结，前端按此渲染）：
 *   成功 200 JSON：
 *   {
 *     ok: true,
 *     project: string,              // 解析到的项目根绝对路径
 *     rootSource: 'session'|'config',
 *     rootReason?: string,          // 回退配置根原因（有则带）
 *     generatedAt: number,          // Date.now()
 *     counts: { ready, partial, draft, missing, total },
 *     artifacts: Artifact[]         // 固定顺序：report-plain, audit, wiki, canvas,
 *                                   // knowledge, memory, intent, governance
 *   }
 *   失败（根缺失/不可用、收集异常）：HTTP 500 JSON：
 *   { ok: false, error: string, artifacts: [] }
 *   —— 与画布清单路由（`canvas/route.js`）同一约定：非 GET/HEAD 一律 405
 *   （带 `Allow: GET, HEAD`），根缺失/读取异常一律 500 并说明原因，绝不返回
 *   一份空清单冒充「没有成果」。前端对 ok:false 显示错误态即可。
 *
 * 项目根按请求解析：与画布列表共用 `resolveRequestRoot`（复用
 * `canvas/route.js` 的同一实现）与 `createSessionRootResolver`——
 * `?session=<id>` → `ctx.sessions.get(id).header.cwd`（存在且是目录）→ 用它；
 * 解析不到退回插件配置根，并在返回体用 `rootSource` / `rootReason` 说明依据。
 *
 * 只读纪律：只支持 GET/HEAD；不写任何文件、不执行外部命令、不联网；不接受
 * 任意路径参数（读取位置全在 `collect.js` 里写死为项目根下已知相对位置）。
 */
import { resolve } from 'node:path'

import { resolveRequestRoot } from '../canvas/route.js'
import { readService } from '../skill/host.js'
import { createSessionRootResolver } from '../workspace-root.js'
import { collectArtifacts } from './collect.js'

/** 路由路径（固定，不接受查询参数决定读哪里，只接受 `?session=` 选工作区）。 */
export const ARTIFACTS_ROUTE_PATH = '/plugin/coderef/artifacts'

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 生成路由处理函数（便于测试直接调用，不依赖真实 server）。
 *
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot 插件配置根
 * @param {((sessionId: string) => any) | null} [options.sessionRoot] 会话根解析器
 * @param {string} [options.intentDir] 宿主显式配置的意图目录覆盖（为空则用 `<root>/intent`）
 * @param {(args: { projectRoot: string, intentDir: string }) => any} [options.collect]
 * @param {() => number} [options.now]
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createArtifactsRouteHandler({
  projectRoot, sessionRoot = null, intentDir = '', collect = collectArtifacts, now = () => Date.now(),
}) {
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: `只支持 GET，收到 ${method}`, artifacts: [] }, { Allow: 'GET, HEAD' })
      return
    }
    const resolved = resolveRequestRoot({ req, projectRoot, sessionRoot })
    const root = typeof resolved.root === 'string' ? resolved.root.trim() : ''
    if (!nonEmpty(root)) {
      sendJson(res, 500, { ok: false, error: '项目根缺失，读不到成果清单', artifacts: [] })
      return
    }
    let result
    try {
      result = collect({ projectRoot: root, intentDir: typeof intentDir === 'string' ? intentDir : '' })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `成果清单读取异常：${String(error?.message ?? error)}`, artifacts: [] })
      return
    }
    if (result?.ok !== true) {
      sendJson(res, 500, { ok: false, error: String(result?.error ?? '成果清单读取失败'), artifacts: [] })
      return
    }
    sendJson(res, 200, {
      ok: true,
      project: resolve(root),
      rootSource: resolved.source === 'session' ? 'session' : 'config',
      ...(nonEmpty(resolved.reason) ? { rootReason: resolved.reason } : {}),
      generatedAt: typeof now === 'function' ? now() : Date.now(),
      counts: result.counts,
      artifacts: result.artifacts,
    })
  }
}

/**
 * 在宿主上注册「成果清单」路由（与 `registerCanvasRoute` 同款注册方式）。
 *
 * 宿主没有 webServer（CLI / TUI）时返回 `{registered:false}`，前端会如实
 * 显示「读不到成果清单」，而不是「还没有成果」。
 *
 * @param {object} options
 * @param {any} options.ctx 宿主 Context
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {string} [options.intentDir] 宿主显式配置的意图目录覆盖
 * @param {((sessionId: string) => any) | null} [options.sessionRoot] 覆盖默认的会话根解析
 * @param {(args: { projectRoot: string, intentDir: string }) => any} [options.collect]
 * @param {() => number} [options.now]
 * @returns {{ registered: boolean, dispose?: () => void, reason?: string }}
 */
export function registerArtifactsRoute({
  ctx, projectRoot, log, intentDir = '', sessionRoot = undefined, collect = undefined, now = undefined,
}) {
  const webServer = readService(ctx, 'webServer')
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主没有 webServer（CLI/TUI 下没有成果页签，也不需要这条路由）' }
  }
  const resolveRoot = sessionRoot !== undefined && sessionRoot !== null
    ? sessionRoot
    : createSessionRootResolver({ ctx, projectRoot })
  try {
    const dispose = webServer.register({
      kind: 'exact',
      path: ARTIFACTS_ROUTE_PATH,
      // 默认就是 required；写出来是为了让"必须登录的 Peer 才能读"成为显式契约。
      auth: 'required',
      handler: createArtifactsRouteHandler({
        projectRoot,
        sessionRoot: resolveRoot,
        intentDir: typeof intentDir === 'string' ? intentDir : '',
        ...(collect ? { collect } : {}),
        ...(now ? { now } : {}),
      }),
    })
    return { registered: true, dispose: typeof dispose === 'function' ? dispose : () => {} }
  } catch (error) {
    log?.warn?.(`coderef-dsh: 成果清单路由注册失败：${String(error?.message ?? error)}`)
    return { registered: false, reason: String(error?.message ?? error) }
  }
}

/** 统一 JSON 响应：同源、不缓存（清单随文件变化，缓存会让"刷新"变成假的）。 */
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
