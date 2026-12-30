/**
 * 已知误报规则的种子表（**只是种子**，运行时以 fp-store 为准）。
 *
 * 运行时真源是项目自己的 `.coderef/dsh/false-positives.json`（`report/fp-store.js`），
 * 由人跑 `scripts/fp-entry.mjs` 写入，或由 AI 在用户明确授权后经
 * `coderef_whitelist(action=add)` 登记具体位置（source=agent-authorized）；
 * 这里登记的两条是随发布物走的实测结论，
 * 作为「还没登记时」的兜底种子，与 `observation/rule-ledger.js` 的人判记录互相引用。
 *
 * 三处都要用同一份判定：
 *   - 人话报告：把误报从「要你管」里拿掉（`report/tech-plain.js`）；
 *   - 常驻巡检：不把误报算进「要紧」（`resident/scan-probe.js`）；
 *   - 模型侧审计：**保留**原始条目，但给命中项打 `known_false_positive`
 *     标记（`tools/declarations/audit.js`）。
 *
 * 种子只按规则 ID 登记，不按文件/行：一条规则被判定为误报，是因为它的
 * 判据在本项目里不成立（例如参数数组式调用拼不进 shell），不是
 * 因为某个位置特殊。按位置登记时请走 fp-store 的 `occurrence` 条目。
 */

/** 规则 ID → 人话解释（本项目的实测结论，不随输入改变）。 */
export const KNOWN_FALSE_POSITIVES = Object.freeze({
  // AGENT-SEC-36（命令注入/Node）原先整条列为误报；内核 6.6.18 起已按调用形态区分
  // （静态可执行文件 + 参数数组 + 无 shell 不报，动态命令与 shell:true 仍报 blocker），
  // 插件层再整条豁免会把真实注入从高危里扣掉，故移除种子，只按 fp-store 逐条登记。
  'IRON-SEC-01':
    '命中的 `turnKey` 是会话标识，不是密钥，没有被盗用的价值，**误报**。',
})

/** 误报的短标签（用于分组展示，不带括号里的技术限定词）。 */
export const FP_LABELS = Object.freeze({
  'IRON-SEC-01': '硬编码凭据',
})

/**
 * 从标题里取出规则 ID，例如 "[AGENT-SEC-36] 命令注入（Node）" → "AGENT-SEC-36"。
 * @param {unknown} title
 * @returns {string}
 */
export function ruleIdOfTitle(title) {
  const text = typeof title === 'string' ? title : ''
  const match = text.match(/^\s*\[([A-Za-z0-9][A-Za-z0-9-]*)\]/)
  return match ? match[1].toUpperCase() : ''
}

/**
 * 这个规则 ID 是否已登记为已知误报。
 * @param {unknown} ruleId
 * @returns {boolean}
 */
export function isKnownFalsePositiveRule(ruleId) {
  return typeof ruleId === 'string'
    && ruleId.length > 0
    && Object.prototype.hasOwnProperty.call(KNOWN_FALSE_POSITIVES, ruleId)
}

/**
 * 把「项目登记者」的规则级条目并进标注集合。
 * 只收 `rule` / `file` 这类能按规则 ID 定位的条目；`occurrence` 必须按指纹匹配，
 * 不能凭正文里的 `[RULE-ID]` 就整条规则标注——那会把同规则的真问题一起标掉。
 *
 * @param {{ extraRules?: Array<{ rule_id?: unknown, label?: unknown, reason?: unknown }> }} [options]
 * @returns {Map<string, { label: string, reason: string }>}
 */
function extraRuleMap(options = {}) {
  const map = new Map()
  const list = Array.isArray(options?.extraRules) ? options.extraRules : []
  for (const raw of list) {
    const ruleId = String(raw?.rule_id ?? '').trim().toUpperCase()
    if (ruleId.length === 0 || isKnownFalsePositiveRule(ruleId) || map.has(ruleId)) continue
    map.set(ruleId, {
      label: typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : ruleId,
      reason: typeof raw?.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : '已登记为误报。',
    })
  }
  return map
}

/**
 * 扫出报告里命中的已知误报规则，按规则聚合计数（同一行重复只算一次）。
 * @param {unknown} report
 * @param {{ extraRules?: Array<{ rule_id?: unknown, label?: unknown, reason?: unknown }> }} [options]
 * @returns {Array<{ rule_id: string, label: string, count: number, reason: string }>}
 */
export function scanKnownFalsePositives(report, options = {}) {
  const source = typeof report === 'string' ? report : ''
  if (source.length === 0) return []
  const extra = extraRuleMap(options)
  const counts = new Map()
  for (const line of source.split('\n')) {
    const seenOnLine = new Set()
    for (const match of line.matchAll(/\[([A-Za-z0-9][A-Za-z0-9-]*)\]/g)) {
      const ruleId = String(match[1]).toUpperCase()
      const known = isKnownFalsePositiveRule(ruleId) || extra.has(ruleId)
      if (!known || seenOnLine.has(ruleId)) continue
      seenOnLine.add(ruleId)
      counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1)
    }
  }
  return [...counts.entries()].map(([ruleId, count]) => {
    const registered = extra.get(ruleId)
    return {
      rule_id: ruleId,
      label: registered?.label || FP_LABELS[ruleId] || ruleId,
      count,
      reason: registered?.reason || KNOWN_FALSE_POSITIVES[ruleId],
    }
  })
}

/**
 * 渲染统一的「已知误报标记」小节；没有命中时返回空串（不留空章节）。
 * @param {Array<{ rule_id: string, label: string, count: number, reason: string }>} marks
 * @returns {string}
 */
export function renderKnownFalsePositiveBlock(marks) {
  if (!Array.isArray(marks) || marks.length === 0) return ''
  return [
    '## 已知误报标记（known_false_positive）',
    '',
    ...marks.map(m => `- \`${m.rule_id}\`（${m.label}）× ${m.count}：${m.reason}`),
    '',
    '原始条目已保留在上文或落盘报告里；不要把它们当成必须修复项，'
      + '也不要把「已标注」当成「已修复」。',
  ].join('\n')
}

/**
 * 给模型侧报告里的已知误报条目打标记，并在末尾附一份规则清单。
 *
 * 纪律：
 *   - **不删原文**：只在命中的 `[RULE-ID]` 后加 `（known_false_positive）`；
 *   - 没有命中时原样返回，连一个空章节都不加（避免正常报告被改动）；
 *   - 只认标题/行首方括号里的规则 ID，不做模糊匹配。
 *
 * @param {unknown} report
 * @param {{ summary?: boolean, extraRules?: Array<{ rule_id?: unknown, label?: unknown, reason?: unknown }> }} [options]
 *        summary=false 时只标注、不附小节；extraRules 来自项目 fp-store 的规则级条目
 * @returns {{ text: string, marks: Array<{ rule_id: string, label: string, count: number, reason: string }> }}
 */
export function annotateKnownFalsePositives(report, options = {}) {
  const source = typeof report === 'string' ? report : ''
  if (source.length === 0) return { text: source, marks: [] }

  const marks = scanKnownFalsePositives(source, options)
  if (marks.length === 0) return { text: source, marks: [] }

  const known = new Set(marks.map(m => m.rule_id))
  const marked = source.split('\n').map((line) => {
    const seenOnLine = new Set()
    return line.replace(/\[([A-Za-z0-9][A-Za-z0-9-]*)\]/g, (whole, rawId) => {
      const ruleId = String(rawId).toUpperCase()
      if (!known.has(ruleId) || seenOnLine.has(ruleId)) return whole
      seenOnLine.add(ruleId)
      return `${whole}（known_false_positive）`
    })
  }).join('\n')

  if (options.summary === false) return { text: marked, marks }
  const block = renderKnownFalsePositiveBlock(marks)
  return { text: `${marked}\n\n${block}`, marks }
}
