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
 */

/** Facts beyond this count crowd the digest without adding decisions. */
const MAX_ITEMS = 8

/** Bookkeeping the kernel emits beside the facts; not facts themselves. */
const METADATA = new Set(['source', 'side_dirs', 'recovered_from', 'updated_at'])

/**
 * @param {object} options
 * @param {{ call: Function, available: boolean, start: Function }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.ttlMs]
 * @returns {() => Promise<string>}
 */
export function createMemoryDigest({ backend, projectRoot, ttlMs = 600_000 }) {
  let cached = ''
  let at = 0
  let inFlight = null

  /**
   * @param {any} response
   * @returns {string}
   */
  function format(response) {
    const digest = response?.context?.memory_digest ?? response?.memory_digest ?? response
    if (digest === null || typeof digest !== 'object') return ''
    const items = Array.isArray(digest.items) ? digest.items : []
    if (items.length === 0) return ''
    const lines = items
      .filter(item => !METADATA.has(String(item?.kind ?? '')))
      .slice(0, MAX_ITEMS)
      .map(item => (typeof item?.text === 'string' ? `- ${item.kind ?? '事实'}：${item.text}` : ''))
      .filter(line => line.length > 0)
    if (lines.length === 0) return ''
    return ['[记忆] 环境事实（确定性扫描，非模型推断）', ...lines].join('\n')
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
        const text = format(response)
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
