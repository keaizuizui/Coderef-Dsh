/**
 * Capability probe: say out loud when a layer quietly degraded.
 *
 * The plugin has seven layers that each swallow their own failures. The result
 * is a runtime that looks healthy while the graph has zero edges and every
 * impact query is trivially empty. This module does one thing: ask the kernel
 * for its real `stats` and turn the answer into an explicit capability verdict
 * that callers can inject into a turn.
 *
 * It never throws at the caller. An unreachable kernel is a *capability answer*
 * (`kernel: 'unavailable'`), not an exception — the point of the probe is that
 * a missing capability is data, not noise to be caught and hidden.
 */

/** How long a measurement is reused before asking the kernel again. */
const DEFAULT_TTL_MS = 300_000

/**
 * @typedef {'ready' | 'unavailable'} KernelState
 * @typedef {'full' | 'files-only' | 'empty' | 'unknown'} GraphState
 * @typedef {'symbolic' | 'file-level' | 'unknown'} AuditState
 *
 * @typedef {object} Capability
 * @property {KernelState} kernel
 * @property {GraphState} graph
 * @property {AuditState} audit
 * @property {string} reason empty when nothing degraded
 * @property {number} measuredAt epoch ms
 */

/**
 * Coerce a kernel counter to a non-negative integer.
 *
 * The kernel is inconsistent on purpose: `node_count` is a number but
 * `ast_files` is a string (`"22"`). An absent or malformed value means "the
 * kernel reported no such data", which is counted as zero rather than guessed.
 * @param {unknown} value
 * @returns {number}
 */
function toCount(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n)
}

/**
 * Build one probe instance.
 *
 * @param {object} config
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any> }} config.backend
 *   kernel bridge (see backend/client.js). Only `call` is required.
 * @param {string | (() => string)} config.projectRoot project to measure
 * @param {number} [config.ttlMs] measurement reuse window; defaults to 5 minutes
 * @returns {{ probe: () => Promise<Capability>, summary: () => string }}
 */
export function createCapabilityProbe({ backend, projectRoot, ttlMs = DEFAULT_TTL_MS }) {
  if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
    throw new TypeError('createCapabilityProbe requires a backend with call()')
  }

  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS

  /** @type {Capability | null} */
  let cached = null
  let cachedAt = 0
  /** @type {Promise<Capability> | null} */
  let inflight = null

  function resolveRoot() {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof root === 'string' ? root : ''
  }

  /**
   * Ask the kernel for graph statistics and classify the answer.
   * Every failure is folded into a Capability; nothing escapes.
   * @returns {Promise<Capability>}
   */
  async function measure() {
    const measuredAt = Date.now()

    let stats
    try {
      stats = await backend.call('coderef_query', {
        query_type: 'stats',
        project_path: resolveRoot(),
      })
    } catch (error) {
      const detail = String(/** @type {any} */ (error)?.message ?? error ?? '').trim()
      return {
        kernel: 'unavailable',
        graph: 'unknown',
        audit: 'unknown',
        reason: detail.length > 0
          ? `内核不可达：${detail}；图谱查询与审计均不可用`
          : '内核不可达：图谱查询与审计均不可用',
        measuredAt,
      }
    }

    // A non-object payload means the kernel answered but not with statistics
    // (a raw string, null, an array). The capability cannot be established.
    if (stats === null || typeof stats !== 'object' || Array.isArray(stats)) {
      return {
        kernel: 'ready',
        graph: 'unknown',
        audit: 'unknown',
        reason: '图谱统计结果无法识别：影响面/调用链查询与审计结论均不可信',
        measuredAt,
      }
    }

    // `stats.error` means the query itself failed (as opposed to an empty graph,
    // which the kernel reports with zero counters). Do not mistake one for the other.
    if (typeof stats.error === 'string' && stats.error.trim().length > 0) {
      return {
        kernel: 'ready',
        graph: 'unknown',
        audit: 'unknown',
        reason: `图谱统计查询失败：${stats.error.trim()}；影响面查询与审计结论不可信`,
        measuredAt,
      }
    }

    const nodeCount = toCount(stats.node_count)
    const edgeCount = toCount(stats.edge_count)
    const astFiles = toCount(stats.ast_files)

    /** @type {GraphState} */
    let graph
    if (edgeCount > 0) graph = 'full'
    else if (nodeCount > 0) graph = 'files-only'
    else graph = 'empty'

    /** @type {AuditState} */
    const audit = astFiles > 0 ? 'symbolic' : 'file-level'

    const reasons = []
    if (graph === 'files-only') {
      reasons.push('图谱只有文件节点、零条边：影响面/调用链查询恒为空')
    } else if (graph === 'empty') {
      reasons.push('图谱为空：影响面/调用链查询无数据可用')
    }
    if (audit === 'file-level') {
      reasons.push('审计仅覆盖文件级统计，符号级结论不可得')
    }

    return {
      kernel: 'ready',
      graph,
      audit,
      reason: reasons.join('；'),
      measuredAt,
    }
  }

  /**
   * Return the current capability, reusing a recent measurement and coalescing
   * concurrent callers into a single kernel request (single-flight).
   * @returns {Promise<Capability>}
   */
  function probe() {
    const now = Date.now()
    if (cached !== null && now - cachedAt < ttl) {
      return Promise.resolve(cached)
    }
    if (inflight !== null) return inflight

    inflight = measure()
      .then(capability => {
        cached = capability
        cachedAt = Date.now()
        return capability
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  /**
   * One injectable line describing the degradation, or '' when healthy.
   * It only reports what has *actually been measured*: an unprobed instance
   * stays silent rather than guessing.
   * @returns {string}
   */
  function summary() {
    if (cached === null || cached.reason.length === 0) return ''

    const parts = []
    if (cached.kernel === 'unavailable') {
      parts.push('内核不可达，图谱查询与审计不可用')
    }
    if (cached.graph === 'files-only') {
      parts.push('图谱仅文件级（零条边），影响面查询不可用')
    } else if (cached.graph === 'empty') {
      parts.push('图谱为空，影响面/调用链查询不可用')
    } else if (cached.graph === 'unknown' && cached.kernel !== 'unavailable') {
      parts.push('图谱能力未知，统计结果无法识别')
    }
    if (cached.audit === 'file-level' && cached.kernel !== 'unavailable') {
      parts.push('审计仅文件级，符号级结论不可得')
    }
    if (cached.audit === 'unknown' && cached.kernel !== 'unavailable' && cached.graph !== 'unknown') {
      parts.push('审计能力未知')
    }

    return parts.length > 0 ? `[能力] ${parts.join('；')}` : ''
  }

  return { probe, summary }
}
