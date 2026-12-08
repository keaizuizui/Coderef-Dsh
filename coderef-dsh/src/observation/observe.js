/**
 * Tool observer: the only place the plugin watches execution.
 *
 * Registered on the `tools/execute` waterfall. It never changes a result — it
 * only records that a mutation landed, so a later turn can say what changed and
 * a repeated violation can be escalated.
 */
import { isAbsolute, join, normalize } from 'node:path'

import { relativeTo, toPosix } from '../intent/glob.js'
import { touchedPaths } from '../guards/patch.js'
import { sessionKey } from '../guards/deny.js'

/**
 * @param {object} options
 * @param {any} options.trace
 * @param {() => string} options.projectRoot
 * @param {(path: string) => void} [options.onMutation] told once per landed path
 * @returns {(exec: any, next: () => Promise<any>) => Promise<any>}
 */
export function createToolObserver({ trace, projectRoot, onMutation }) {
  return async function coderefObserve(exec, next) {
    const result = await next()
    // Observation must never be able to break execution: a host problem caused
    // by a bookkeeping bug is exactly the upgrade trap this layer must avoid.
    try {
      if (result?.isError === true) return result
      const paths = touchedPaths(exec?.name, exec?.arguments)
      if (paths.length === 0) return result
      const root = projectRoot()
      for (const candidate of paths) {
        const abs = isAbsolute(candidate) ? normalize(candidate) : join(root, candidate)
        const rel = relativeTo(toPosix(abs), root)
        trace.recordWrite(sessionKey(exec), rel)
        onMutation?.(rel)
      }
    } catch {
      // Bookkeeping failed; the call itself already succeeded.
    }
    return result
  }
}
