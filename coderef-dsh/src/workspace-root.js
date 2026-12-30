/**
 * 工作区根的统一解析与作用域。
 *
 * 为什么需要这一层：插件是常驻的，配置根 `projectRoot` 在宿主启动时就定了；
 * 但同一个宿主里可以先后打开不同工作区的会话。只按配置根读写，四态注入、报告页、
 * 宿主的画布工具会一直指着旧项目，而画布列表又按请求里的 sessionId 解析，
 * 同一屏里就出现两套根（issue #23）。
 *
 * 唯一口径（与画布列表原实现一致）：
 *   1. 能从宿主 `ctx.sessions.get(sessionId).header.cwd` 读到会话工作目录，且该目录
 *      存在、是目录 → 用它，`source:'session'`；
 *   2. 否则退回插件配置根，`source:'config'`，并带 `reason` 说明为什么退回。
 * 会话工作区只有宿主知道，只读它，不从工具参数、模型自述或进程 cwd 猜。
 *
 * 除了解析器，这里还提供 `createWorkspaceScope`：用 AsyncLocalStorage 在一次
 * pre-step / 工具调用的异步范围内绑定解析结果，于是各处 `projectRoot: () => root`
 * 的取值函数不必层层改签名也能落到当前会话工作区；作用域外退回“最近活跃会话”，
 * 再没有就是配置根（保持无会话时的既有行为）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { readService } from './skill/host.js'

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 工作区根的归一化键：只用于 Map 去重/查找，不改变对外展示与落盘用的原始根路径。
 *
 * Windows 路径大小写不敏感：`header.cwd` 与配置根仅大小写不同（或带 `.` / `..`、
 * 重复分隔符）时仍是同一个工作区，不能因此建两套缓存/探针。其它平台保持原样
 * （大小写敏感）。空值返回空串。
 *
 * @param {unknown} root
 * @returns {string}
 */
export function workspaceKey(root) {
  if (!nonEmpty(root)) return ''
  const normalized = resolve(String(root).trim())
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * @typedef {object} RootResolution
 * @property {string} root 绝对路径
 * @property {'session'|'config'} source 依据
 * @property {string} [sessionId] 请求带的会话 id
 * @property {string} [reason] 退回配置根（或会话根不可用）的原因
 */

/**
 * 画布清单与统一工作区共用的按会话 id 解析器。
 *
 * @param {object} options
 * @param {any} options.ctx 宿主 Context（用于读 ctx.sessions）
 * @param {string | (() => string)} options.projectRoot 插件配置根
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => { isDirectory: () => boolean }} [options.stat]
 * @returns {(sessionId?: string) => RootResolution}
 */
export function createSessionRootResolver({
  ctx, projectRoot, exists = existsSync, stat = path => statSync(path),
}) {
  const configuredRoot = () => {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return nonEmpty(value) ? resolve(value) : ''
  }

  return function resolveRoot(sessionId) {
    const fallback = reason => ({
      root: configuredRoot(),
      source: /** @type {'config'} */ ('config'),
      ...(nonEmpty(sessionId) ? { sessionId: String(sessionId) } : {}),
      ...(nonEmpty(reason) ? { reason } : {}),
    })

    const id = nonEmpty(sessionId) ? String(sessionId).trim() : ''
    if (id.length === 0) return fallback('请求没有带会话 id')

    const sessions = readService(ctx, 'sessions')
    if (sessions === null || sessions === undefined || typeof sessions.get !== 'function') {
      return fallback('宿主没有提供 sessions 服务')
    }
    let session
    try {
      session = sessions.get(id)
    } catch (error) {
      return fallback(`读取会话失败：${String(error?.message ?? error)}`)
    }
    if (session === undefined || session === null) return fallback(`会话 ${id} 不在当前宿主里（可能已关闭）`)

    // header.cwd 是会话创建时记录的规范绝对路径；没有就是没有，不去猜。
    const cwd = session.header?.cwd
    if (!nonEmpty(cwd)) return fallback(`会话 ${id} 没有记录工作目录（header.cwd）`)
    const root = resolve(cwd)
    try {
      if (!exists(root)) return fallback(`会话工作目录不存在：${root}`)
      if (stat(root).isDirectory() !== true) return fallback(`会话工作目录不是目录：${root}`)
    } catch (error) {
      return fallback(`会话工作目录不可访问：${root}（${String(error?.message ?? error)}）`)
    }
    return { root, source: 'session', sessionId: id }
  }
}

/**
 * 从会话对象 / 工具 exec / pre-step payload 里取会话 id。
 *
 * 只读宿主已知字段：`agent.session.id`（工具 exec 与 pre-step payload）、
 * `session.id`、`sessionId`，或直接传进来的 session 对象（带 header 的 `{ id }`）。
 * 取不到就返回空串——调用方据此退回配置根，绝不拿别的东西顶替。
 *
 * @param {any} value
 * @returns {string}
 */
export function sessionIdOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return ''
  const candidates = [
    value.agent?.session?.id,
    value.session?.id,
    value.sessionId,
    value.session?.sessionId,
  ]
  for (const candidate of candidates) {
    if (nonEmpty(candidate)) return String(candidate).trim()
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate)
  }
  // 直接传 session 对象（{ id, header: { cwd } }）时，只认带 header 的 id。
  if (nonEmpty(value.id) && value.header !== null && typeof value.header === 'object') {
    return String(value.id).trim()
  }
  return ''
}

/**
 * 工作区根解析 + 异步作用域。
 *
 * @param {object} options
 * @param {any} options.ctx 宿主 Context
 * @param {string | (() => string)} options.projectRoot 插件配置根
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => { isDirectory: () => boolean }} [options.stat]
 */
export function createWorkspaceScope({ ctx, projectRoot, exists = existsSync, stat = path => statSync(path) } = {}) {
  const resolveById = createSessionRootResolver({ ctx, projectRoot, exists, stat })
  const storage = new AsyncLocalStorage()
  /** 最近一次有会话依据的解析结果：作用域外的后台任务按“当前活跃/最近会话”走。 */
  /** @type {RootResolution | null} */
  let lastActive = null

  /**
   * 解析会话工作区根。参数可以是会话 id、exec、pre-step payload 或 session 对象；
   * 解析不到（无会话 / 无 cwd / 目录不存在）退回配置根。
   * @param {any} [sessionLike]
   * @returns {RootResolution}
   */
  function resolveRoot(sessionLike) {
    return resolveById(sessionIdOf(sessionLike))
  }

  /**
   * 记住最近一次（显式发起的）解析结果：后台任务跟随最近活跃工作区。
   *
   * 不只是 `source:'session'` 要记：会话 B 解析不到 cwd 而回退配置根时，
   * 作用域外若还留着更早的会话 A，后台任务就会跑在 A。回退配置根也是本次
   * 解析的真实结论，必须覆盖旧会话根；`active()` 因此返回配置根。
   *
   * @param {RootResolution} resolved
   * @returns {RootResolution}
   */
  function remember(resolved) {
    if (resolved !== null && resolved !== undefined && nonEmpty(resolved.root)) {
      lastActive = resolved
    }
    return resolved
  }

  /**
   * 在给定会话的工作区作用域里执行 fn（同步返回或 Promise 都继承该作用域）。
   * @template T
   * @param {any} sessionLike
   * @param {() => T} fn
   * @returns {T}
   */
  function run(sessionLike, fn) {
    const resolved = remember(resolveRoot(sessionLike))
    return storage.run(resolved, fn)
  }

  /** 当前异步作用域内的解析结果；不在作用域里时为 null。 */
  function current() {
    return storage.getStore() ?? null
  }

  /**
   * 当前生效的解析结果：作用域内按本次会话；作用域外按最近活跃会话；都没有则配置根。
   * @returns {RootResolution}
   */
  function active() {
    const scoped = storage.getStore()
    if (scoped !== null && scoped !== undefined) return scoped
    if (lastActive !== null) return lastActive
    return resolveById('')
  }

  /** 当前生效的工作区根（绝对路径；配置根为空时返回空串）。 */
  function activeRoot() {
    const value = active()?.root
    return nonEmpty(value) ? value : ''
  }

  /** 只取根路径（按会话解析，解析不到退回配置根）。 */
  function rootOf(sessionLike) {
    return resolveRoot(sessionLike).root
  }

  /** 记录当前活跃会话（供作用域外的入口显式标记）。 */
  function markActive(sessionLike) {
    return remember(resolveRoot(sessionLike))
  }

  /** 清掉最近活跃会话（单测/重启用）。 */
  function reset() {
    lastActive = null
  }

  return { resolve: resolveRoot, run, current, active, activeRoot, rootOf, markActive, reset }
}
