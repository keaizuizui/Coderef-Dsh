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
  let cached = ''
  let at = 0
  let inFlight = null

  /**
   * 项目根存在才落盘：单测里的 '/proj' 不该被创建，也不该刷一屏告警。
   * 根不存在时退化为进程内存储（仍然能做 episode 溯源）。
   * @returns {string}
   */
  function episodeFile() {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    if (typeof root !== 'string' || root.length === 0) return ''
    return existsSync(root) ? join(root, '.coderef', 'dsh', 'memory-episodes.jsonl') : ''
  }

  /**
   * episode 存储按落盘文件懒建并缓存：projectRoot 是函数时可能随生效根切换
   * （父工作区下探到子项目 B），构造时不能把路径固化到旧根；各自落的
   * `memory-episodes.jsonl` 仍分开读写。调用方直接注入 episodeStore 时以它为准。
   */
  const storesByFile = new Map()
  function store() {
    if (episodeStore !== undefined && episodeStore !== null) return episodeStore
    const file = episodeFile()
    const key = file.length > 0 ? file : '(in-memory)'
    let instance = storesByFile.get(key)
    if (instance === undefined) {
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
    if (Date.now() - at < ttlMs && cached.length > 0) return cached
    if (inFlight !== null) return inFlight

    inFlight = (async () => {
      try {
        if (!backend.available && !(await backend.start())) return cached
        const response = await backend.call(
          'coderef_operation_memory',
          { action: 'recover', project_path: projectRoot() },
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
        if (items.length > 0) {
          // episode 先落，再渲染：渲染读的是「当前仍然有效的事实」，
          // 不是这一轮的原始返回——被推翻的旧事实不该再出现在注入里。
          store().recordEpisode({
            source: 'operation_memory',
            trigger: 'refresh',
            session: 'global',
            items,
          })
        }
        const text = store().render({ maxItems: MAX_ITEMS, maxAgeMs })
        if (text.length > 0) {
          cached = text
          at = Date.now()
        }
        return cached
      } catch {
        // Environment facts are a convenience; losing them costs nothing that a
        // turn depends on, so the previous digest stands.
        return cached
      } finally {
        inFlight = null
      }
    })()

    return inFlight
  }
}
