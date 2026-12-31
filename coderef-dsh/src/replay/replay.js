/**
 * 判定回放（replay，6.6.41 / 对标 RAGFlow ReplayEngine 的「重放 + diff」）。
 *
 * 把事件日志里记录的「判定 + 输入快照」重新算一遍，与当时记录的结果比对——不一致就是
 * 行为漂移的证据（diff）。只重放**纯确定性**的判定（无 IO、无模型、无时间依赖）：
 *
 *   - `evidence_gate`：payload `{ snapshot, state, line }`
 *       → 重算 `evaluateEvidenceGate(snapshot)` 与 `renderEvidenceGateLine(result)`，
 *         比对 `state` 与 `line`；
 *   - `inject_relevance`：payload `{ mode, latest, related }`
 *       → `mode === 'auto' && latest 非空` 时重算 `isProjectRelated(latest)`，比对 `related`；
 *         其它情况 `related` 必须为空（不适用，不参与判定）。
 *
 * 其它 kind 计 `skipped`（不认识就跳过，不假装通过）；畸形事件同样 skipped，不抛错。
 */

import { evaluateEvidenceGate, renderEvidenceGateLine } from '../context/evidence-gate.js'
import { isProjectRelated } from '../context/relevance.js'

/**
 * @param {any[]} events
 * @returns {{ checked: number, skipped: number, mismatched: number, diffs: { index: number, kind: string, field: string, expected: any, actual: any }[] }}
 */
export function replayEvents(events) {
  const list = Array.isArray(events) ? events : []
  /** @type {{ index: number, kind: string, field: string, expected: any, actual: any }[]} */
  const diffs = []
  let checked = 0
  let skipped = 0

  list.forEach((event, index) => {
    if (event === null || typeof event !== 'object' || typeof event.kind !== 'string') {
      skipped += 1
      return
    }
    if (event.kind === 'evidence_gate') {
      checked += 1
      const payload = event.payload !== null && typeof event.payload === 'object' ? event.payload : {}
      const result = evaluateEvidenceGate(payload.snapshot)
      const line = renderEvidenceGateLine(result)
      if (result.state !== payload.state) {
        diffs.push({ index, kind: event.kind, field: 'state', expected: payload.state, actual: result.state })
      }
      if (line !== payload.line) {
        diffs.push({ index, kind: event.kind, field: 'line', expected: payload.line, actual: line })
      }
      return
    }
    if (event.kind === 'inject_relevance') {
      checked += 1
      const payload = event.payload !== null && typeof event.payload === 'object' ? event.payload : {}
      const mode = payload.mode === 'always' || payload.mode === 'off' ? payload.mode : 'auto'
      const latest = typeof payload.latest === 'string' ? payload.latest : ''
      const expectedRelated = mode === 'auto' && latest.length > 0 ? isProjectRelated(latest) : null
      const actualRelated = payload.related === null || payload.related === undefined
        ? null
        : payload.related === true
      if (actualRelated !== expectedRelated) {
        diffs.push({ index, kind: event.kind, field: 'related', expected: expectedRelated, actual: actualRelated })
      }
      return
    }
    skipped += 1
  })

  return { checked, skipped, mismatched: diffs.length, diffs }
}
