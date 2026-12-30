/**
 * Memory digest: the environment facts the kernel already knows.
 *
 * The kernel's `operation_memory` recovers where git, python, node and the model
 * actually are — deterministically, without a model. That is the memory layer the
 * old host only surfaced when the model remembered to ask. Here it is read on a
 * timer and injected like everything else.
 *
 * Cached because it scans the environment: the facts change on the scale of
 * machines, not turns.
 *
 * 12-16 补的一层（Graphiti 的 episode + 事实有效期）：每轮扫描记一条 episode，
 * 事实都指向它；同一事实再次被看到时旧记录**失效而非删除**。所以「这条环境事实
 * 是什么时候学到的、依据哪次扫描、有没有被推翻」查得回来。注入只列仍然有效的
 * 事实，太久的标「过期未复核」——不把旧观测当永远新鲜。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_MAX_AGE_MS, createEpisodeStore } from './episode.js'

/** Facts beyond this count crowd the digest without adding decisions. */
const MAX_ITEMS = 8

/** Cap on per-root episode store instances kept in memory (long-lived host, many workspaces). */
const MAX_STORES = 64

/** Bookkeeping the kernel emits beside the facts; not facts themselves. */
const METADATA = new Set(['source', 'side_dirs', 'recovered_from', 'updated_at'])

/**
 * @param {object} options
 * @param {{ call: Function, available: boolean, start: Function }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.ttlMs]
 * @param {any} [options.episodeStore] 注入的 episode 存储（单测用；缺省按项目根建）
 * @param {any} [options.log]
 * @param {number} [options.maxAgeMs] 事实多久没被复核就标「需复核」
 * @param {(type: string, payload?: any) => any} [options.onEvent] 事件出口（默认无）
 * @returns {() => Promise<string>}
 */
export function createMemoryDigest({ backend, projectRoot, ttlMs = 600_000, episodeStore, log, maxAgeMs = DEFAULT_MAX_AGE_MS, onEvent }) {
  // 缓存带 root 归属：A→B 切换后不能命中 A 的缓存（否则不调用 backend、不写 B 账本，
  // 还会把 A 的环境事实注进 B）。只有同一 root 且未过 ttl 才复用。
  let cached = ''
  let cachedRoot = ''
  let at = 0
  // in-flight 也按 root 记录：等待期间根切换时，旧请求的结果仍写回发起时的根，
  // 且不会把旧 root 的结果当成新 root 的答案返回。
  let inFlight = null

  function currentRoot() {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof root === 'string' ? root : ''
  }

  /**
   * 项目根存在才落盘：单测里的 '/proj' 不该被创建，也不该刷一屏告警。
   * 根不存在时退化为进程内存储（仍然能做 episode 溯源）。
   * @param {string} root 发起本次恢复时解析到的项目根
   * @returns {string}
   */
  function episodeFileFor(root) {
    if (typeof root !== 'string' || root.length === 0) return ''
    return existsSync(root) ? join(root, '.coderef', 'dsh', 'memory-episodes.jsonl') : ''
  }

  /**
   * episode 存储按落盘文件懒建并缓存：projectRoot 是函数时可能随生效根切换
   * （父工作区下探到子项目 B），构造时不能把路径固化到旧根；各自落的
   * `memory-episodes.jsonl` 仍分开读写。调用方直接注入 episodeStore 时以它为准。
   * 传入的 root 是调用方在发起请求前就捕获的那一个，await 之后不再重取。
   */
  const storesByFile = new Map()
  function storeFor(root) {
    if (episodeStore !== undefined && episodeStore !== null) return episodeStore
    const file = episodeFileFor(root)
    const key = file.length > 0 ? file : '(in-memory)'
    let instance = storesByFile.get(key)
    if (instance === undefined) {
      if (storesByFile.size >= MAX_STORES) {
        for (const oldest of storesByFile.keys()) {
          storesByFile.delete(oldest)
          if (storesByFile.size < MAX_STORES) break
        }
      }
      instance = createEpisodeStore({ file, log })
      storesByFile.set(key, instance)
    }
    return instance
  }

  /**
   * Pull the fact items out of whatever shape the kernel answered with.
   * @param {any} response
   * @returns {Array<{ kind: string, text: string }>}
   */
  function itemsOf(response) {
    const digest = response?.context?.memory_digest ?? response?.memory_digest ?? response
    if (digest === null || typeof digest !== 'object') return []
    const items = Array.isArray(digest.items) ? digest.items : []
    return items
      .filter(item => !METADATA.has(String(item?.kind ?? '')))
      .filter(item => typeof item?.text === 'string' && item.text.trim().length > 0)
      .slice(0, MAX_ITEMS)
      .map(item => ({ kind: String(item.kind ?? '事实'), text: item.text.trim() }))
  }

  return async function memoryDigest() {
    const root = currentRoot()
    const sameRootCache = cachedRoot === root ? cached : ''
    if (sameRootCache.length > 0 && Date.now() - at < ttlMs) return sameRootCache
    if (inFlight !== null && inFlight.root === root) return inFlight.promise

    const token = { root, promise: null }
    // 先挂上 inFlight 再启动异步体：即使 backend 同步抛错、finally 同步执行也能清干净。
    inFlight = token
    token.promise = (async () => {
      try {
        if (!backend.available && !(await backend.start())) return sameRootCache
        const response = await backend.call(
          'coderef_operation_memory',
          { action: 'recover', project_path: root },
          { timeoutMs: 30_000 },
        )
        const items = itemsOf(response)
        // 事件说的是「recover 真的回来了」这件事，不是「记忆有内容」：
        // 0 项也是答案（空环境），外部据此判断链路走通即可。
        onEvent?.('recover.finished', {
          source: 'digest',
          items: items.length,
          status: typeof response?.status === 'string' ? response.status : '',
        })
        // 用发起请求前捕获的 root 落账本与渲染：await 期间生效根切到别处，
        // 这次恢复出的事实也不会写进另一个项目的 memory-episodes.jsonl。
        const target = storeFor(root)
        if (items.length > 0) {
          // episode 先落，再渲染：渲染读的是「当前仍然有效的事实」，
          // 不是这一轮的原始返回——被推翻的旧事实不该再出现在注入里。
          target.recordEpisode({
            source: 'operation_memory',
            trigger: 'refresh',
            session: 'global',
            items,
          })
        }
        const text = target.render({ maxItems: MAX_ITEMS, maxAgeMs })
        if (text.length > 0) {
          cached = text
          cachedRoot = root
          at = Date.now()
          return text
        }
        return sameRootCache
      } catch {
        // Environment facts are a convenience; losing them costs nothing that a
        // turn depends on, so the previous digest stands（只对同一 root 而言）。
        return sameRootCache
      } finally {
        if (inFlight === token) inFlight = null
      }
    })()

    return token.promise
  }
}
