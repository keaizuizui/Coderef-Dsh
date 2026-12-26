/**
 * 记分口径指纹（与 Python 内核 `core/scorecard.py::_criteria_digest` 同构）。
 *
 * 为什么要有：`.coderef/scorecard.json` 里的分是按「当时的权重 / 阈值 / 等级」
 * 算的。若之后口径被改（调权重、改等级线、换描述口径），旧卡片里的分数就不再
 * 代表现行口径——继续当现行结论读，会「用旧口径的读数当新事实」。这里给出
 * 口径的语义指纹（只取影响打分语义的字段），用于读取侧比对：
 *   - 卡片 `criteria_digest` == 当前 weights 文件的 digest → 口径未变，分数可信；
 *   - 不相等 → 口径已变，旧分数要标「按旧口径、需重算」；
 *   - 卡片没有 `criteria_digest`（旧版内核产出）→ 无法比较，如实标「无口径指纹」。
 *
 * 同构约束（与 Python 两边必须算出同一串，否则比对必错）：
 *   - 归一规则一致：照 `_normalize_config` 的缺省字段；
 *   - 规范 JSON：sort_keys、`separators=(',',':')`、ensure_ascii=False（Python）；
 *     Node 侧用 `JSON.stringify` 且保证与 Python 的 `ensure_ascii=False` 输出一致
 *     **只对结构做排序**，不依赖对象键序。
 *   - 注意：Python `json.dumps(..., ensure_ascii=False)` 对非 ASCII 原样输出；
 *     Node `JSON.stringify` 同样保留原字符 → 两边字节一致（需保证键序排序一致）。
 */
import { createHash } from 'node:crypto'

/** 内置兜底口径（与 Python `_FALLBACK_CONFIG` 对应；文件缺失时用）。 */
const FALLBACK = {
  dimensions: [
    { id: 'structure', name: '结构健康', weight: 0.25, desc: '', source_tool: 'coderef_arch_audit' },
    { id: 'alignment', name: '架构对齐', weight: 0.2, desc: '', source_tool: 'coderef_arch_gap' },
    { id: 'findings', name: '审计发现', weight: 0.25, desc: '', source_tool: 'coderef_audit' },
    { id: 'governance', name: '治理闭环', weight: 0.15, desc: '', source_tool: 'coderef_gov_report' },
    { id: 'docs', name: '文档与规范', weight: 0.15, desc: '', source_tool: 'coderef_docs' },
  ],
  thresholds: { min_score: 60, fail_on_below: false },
  grades: { A: 85, B: 70, C: 60 },
}

/**
 * 与 Python `_normalize_config` 同构的归一：只保留语义字段并补默认。
 * @param {any} raw
 * @returns {{ dimensions: Array<any>, thresholds: any, grades: any } | null}
 */
export function normalizeCriteria(raw) {
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.dimensions) || raw.dimensions.length === 0) {
    return null
  }
  const dimensions = raw.dimensions.map(d => ({
    id: String(d?.id ?? ''),
    name: String(d?.name ?? d?.id ?? ''),
    weight: Number(d?.weight),
    desc: String(d?.desc ?? ''),
    source_tool: String(d?.source_tool ?? ''),
  }))
  if (dimensions.some(d => d.id.length === 0 || !Number.isFinite(d.weight) || d.weight < 0)) return null
  const th = raw.thresholds && typeof raw.thresholds === 'object' ? raw.thresholds : {}
  const minScore = Number(th.min_score ?? 60)
  if (!Number.isFinite(minScore)) return null
  const thresholds = { min_score: minScore, fail_on_below: Boolean(th.fail_on_below ?? false) }
  const g = raw.grades && typeof raw.grades === 'object' ? raw.grades : {}
  const grades = {
    A: Number(g.A ?? 85),
    B: Number(g.B ?? 70),
    C: Number(g.C ?? 60),
  }
  return { dimensions, thresholds, grades }
}

/** Canonical JSON：键按字典序递归排序，无空格，与 Python `sort_keys=True, separators=(',',':')` 同形。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

/**
 * 口径语义指纹 sha256（与 Python `_criteria_digest` 同构）。
 * @param {any} raw 原始 scorecard_weights.json 内容（或 `{dimensions,thresholds,grades}`）
 * @returns {string} `sha256:<hex>`；输入无法归一时返回 `''`
 */
export function criteriaDigest(raw) {
  const normalized = normalizeCriteria(raw)
  if (normalized === null) return ''
  const semantic = {
    dimensions: normalized.dimensions.map(d => ({
      id: d.id, name: d.name, weight: d.weight, desc: d.desc, source_tool: d.source_tool,
    })),
    thresholds: normalized.thresholds,
    grades: normalized.grades,
  }
  return 'sha256:' + createHash('sha256').update(canonicalJson(semantic), 'utf8').digest('hex')
}

export { FALLBACK }
