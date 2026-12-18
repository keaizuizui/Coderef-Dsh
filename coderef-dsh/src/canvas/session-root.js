/**
 * 画布清单的项目根解析：**先看当前会话，再退回插件配置**。
 *
 * 为什么不能只用配置里的 `projectRoot`：插件是常驻的，配置根在宿主启动时就定了，
 * 但同一个宿主里可以先后打开不同工作区的会话。只按配置根扫，列表会一直指着
 * 旧项目——用户在 B 工作区看到的却是 A 的画布，且没有任何提示。
 *
 * 会话工作区只有宿主知道：`ctx.sessions.get(sessionId).header.cwd` 是会话创建时
 * 记录的规范绝对路径（dsh-session types.ts:SessionHeader.cwd）。这里只读它，
 * 不从工具参数、模型自述或进程 cwd 猜。
 *
 * 解析不到（会话不存在、没记 cwd、目录已被删）时**退回配置根**，并把
 * `source:'config'` 与原因一起返回：侧栏必须能说清"这些画布是按哪个根列出来的"，
 * 而不是让人以为它跟着会话走了。
 */
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { readService } from '../skill/host.js'

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * @typedef {object} RootResolution
 * @property {string} root 绝对路径
 * @property {'session'|'config'} source 依据
 * @property {string} [sessionId] 请求带的会话 id
 * @property {string} [reason] 退回配置根（或会话根不可用）的原因
 */

/**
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
