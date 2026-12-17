/**
 * 严重级别的唯一口径。
 *
 * 原始级别（blocker / critical / high / medium / low / info）来自内核 findings；
 * 给用户看的只有三档（高危 / 中危 / 低危）。这两件事以前各写一遍：
 *   - `tools/declarations/audit.js` 的 SEVERITY_ORDER 里有 blocker，
 *   - `context/audit-conclusion.js` 的 categoryOf 不认 blocker，
 *   - `context/state-detail.js` 的 levelsOf 认 blocker。
 * 同一个 blocker 在三处得到三种结论，于是「有没有高危」会随渲染路径变化。
 *
 * 所以映射收在这里：谁要判档位都调这里，不再各自维护一份表。
 */

/** 原始级别的稳定顺序（排序用；unknown 永远在最后）。 */
export const SEVERITY_ORDER = Object.freeze([
  'blocker', 'critical', 'high', 'medium', 'low', 'info', 'unknown',
])

/** 原始级别 → 三档（blocker 与 critical/high 同级：都是「高危」）。 */
const BAND_OF = Object.freeze({
  blocker: 'high',
  critical: 'high',
  high: 'high',
  medium: 'medium',
  low: 'low',
})

/** 三档的固定顺序（渲染用）。 */
export const BAND_ORDER = Object.freeze(['high', 'medium', 'low'])

/** 三档的中文标签。 */
export const BAND_LABEL = Object.freeze({ high: '高危', medium: '中危', low: '低危' })

/**
 * 原始级别 → 'high' | 'medium' | 'low'；不认识的级别返回空串（不猜）。
 * @param {unknown} severity
 * @returns {'high' | 'medium' | 'low' | ''}
 */
export function severityBand(severity) {
  const value = typeof severity === 'string' ? severity.trim().toLowerCase() : ''
  return /** @type {any} */ (BAND_OF[value] ?? '')
}

/**
 * 原始级别 → 中文档位（高危 / 中危 / 低危）；不认识返回空串。
 * @param {unknown} severity
 * @returns {string}
 */
export function bandLabel(severity) {
  const band = severityBand(severity)
  return band === '' ? '' : BAND_LABEL[band]
}

/**
 * 原始级别在 SEVERITY_ORDER 里的位置（排序用；未知排最后）。
 * @param {unknown} severity
 * @returns {number}
 */
export function severityRank(severity) {
  const value = typeof severity === 'string' ? severity.trim().toLowerCase() : ''
  const index = SEVERITY_ORDER.indexOf(value)
  return index === -1 ? SEVERITY_ORDER.length : index
}
