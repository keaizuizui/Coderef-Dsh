/**
 * 判定回放（replay，6.6.41 / 对标 RAGFlow ReplayEngine 的「重放 + diff」；6.7.1 收紧）。
 *
 * 把事件日志里记录的「判定 + 输入快照」重新算一遍，与当时记录的结果比对——不一致就是
 * 行为漂移的证据（diff）。只重放**纯确定性**的判定（无 IO、无模型、无时间依赖）：
 *
 *   - `evidence_gate`：payload `{ snapshot, state, line }`
 *       → 重算 `evaluateEvidenceGate(snapshot)` 与 `renderEvidenceGateLine(result)`，
 *         比对 `state` 与 `line`；
 *   - `inject_relevance`：payload `{ mode, latestChars, latestSha1, related }`（6.7.1 起不落原文）
 *       或旧格式 `{ mode, latest, related }`：
 *       · 有原文（旧事件 / 显式 opt-in）：`mode==='auto' && latest 非空` 时重算
 *         `isProjectRelated(latest)` 比对 `related`；其它情况 `related` 必须为 null；
 *       · 无原文（隐私默认）：只做**结构一致性校验**——`always`/`off` 或 `latestChars===0` 时
 *         `related` 必须为 null；`auto` 且有消息时 `related` 必须是布尔且 `latestSha1` 非空。
 *         （不假装重算过分类器：文档写明这是结构校验。）
 *
 * 识别了 kind 但缺必需字段的畸形事件 → `skipped`（不当成 checked 通过，不抛错）；
 * 不认识的 kind → `skipped`。
 */

import { evaluateEvidenceGate, renderEvidenceGateLine } from '../context/evidence-gate.js'
import { isProjectRelated } from '../context/relevance.js'

const INJECT_MODES = new Set(['auto', 'always', 'off'])

/** @param {any} v */
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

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
    if (!isObj(event) || typeof event.kind !== 'string') {
      skipped += 1
      return
    }
    if (event.kind === 'evidence_gate') {
      const payload = event.payload
      if (!isObj(payload) || !('snapshot' in payload) || typeof payload.state !== 'string' || typeof payload.line !== 'string') {
        skipped += 1
        return
      }
      checked += 1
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
      const payload = event.payload
      if (!isObj(payload) || !INJECT_MODES.has(payload.mode)) {
        skipped += 1
        return
      }
      const relatedOk = payload.related === null || typeof payload.related === 'boolean'
      // 旧格式：带字符串 `latest`（哪怕空串）——「没有用户消息」的旧事件也要能重放（6.7.3）。
      const hasLegacyLatest = typeof payload.latest === 'string'
      const hasChars = typeof payload.latestChars === 'number' && Number.isFinite(payload.latestChars) && payload.latestChars >= 0
      if (!relatedOk || (!hasLegacyLatest && !hasChars)) {
        skipped += 1
        return
      }
      checked += 1
      if (hasLegacyLatest) {
        // 有原文（旧事件或显式 opt-in）：重算分类器并比对；空串 → 期望 related 为 null。
        const latest = payload.latest
        const expected = payload.mode === 'auto' && latest.length > 0 ? isProjectRelated(latest) : null
        const actual = payload.related === null ? null : payload.related === true
        if (actual !== expected) {
          diffs.push({ index, kind: event.kind, field: 'related', expected, actual })
        }
        return
      }
      // 无原文（隐私默认）：只做结构一致性校验，不假装重算过分类器。
      if (payload.mode !== 'auto' || payload.latestChars === 0) {
        if (payload.related !== null) {
          diffs.push({ index, kind: event.kind, field: 'related', expected: null, actual: payload.related })
        }
        return
      }
      if (typeof payload.related !== 'boolean') {
        diffs.push({ index, kind: event.kind, field: 'related', expected: 'boolean', actual: payload.related })
      }
      if (typeof payload.latestSha1 !== 'string' || payload.latestSha1.length === 0) {
        diffs.push({ index, kind: event.kind, field: 'latestSha1', expected: '非空 sha1', actual: payload.latestSha1 })
      }
      return
    }
    skipped += 1
  })

  return { checked, skipped, mismatched: diffs.length, diffs }
}
