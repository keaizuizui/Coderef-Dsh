/**
 * 快照对比（阶段五批次 J）：把两份快照的指标清单分成五类变化。
 *
 * 排序原则：退化为不可算（有值 → null）比任何数字下降都更重要，
 * 所以它单独一类并带 significant:true，渲染时最靠前、最显眼。
 * null → 有值是好事（数据够了，指标可算了），单列「变为可算」。
 *
 * 这里只做比较，不做任何评价：不判断「变好变坏」，不把 null 补成 0。
 */

/**
 * 指标的 value 是否为可用数值（null 不是）。
 * @param {any} metric
 * @returns {boolean}
 */
function hasValue(metric) {
  const value = Number(metric?.value)
  return metric?.value !== null && metric?.value !== undefined && Number.isFinite(value)
}

/**
 * 两份指标清单的五类对比。
 * @param {Array<Record<string, any>>} previous 上一份快照的指标（可为空）
 * @param {Array<Record<string, any>>} current 本次的指标（可为空）
 * @returns {{
 *   changed: Array<{ name: string, from: number, to: number }>,
 *   became_computable: Array<{ name: string, from: null, to: number, numerator: number, denominator: number }>,
 *   became_uncomputable: Array<{ name: string, from: number, to: null, reason: string, significant: true }>,
 *   still_uncomputable: Array<{ name: string, reason: string }>,
 *   added: string[],
 *   removed: string[],
 * }}
 */
export function diffIndicators(previous, current) {
  const prevMap = new Map((Array.isArray(previous) ? previous : []).map(metric => [String(metric?.name ?? ''), metric]))
  const curMap = new Map((Array.isArray(current) ? current : []).map(metric => [String(metric?.name ?? ''), metric]))

  /** @type {Array<{ name: string, from: number, to: number }>} */
  const changed = []
  /** @type {Array<{ name: string, from: null, to: number, numerator: number, denominator: number }>} */
  const becameComputable = []
  /** @type {Array<{ name: string, from: number, to: null, reason: string, significant: true }>} */
  const becameUncomputable = []
  /** @type {Array<{ name: string, reason: string }>} */
  const stillUncomputable = []

  for (const [name, cur] of curMap) {
    const prev = prevMap.get(name)
    if (prev === undefined) continue // 新增/消失单列
    const prevHad = hasValue(prev)
    const curHad = hasValue(cur)
    if (!prevHad && curHad) {
      becameComputable.push({
        name,
        from: null,
        to: Number(cur.value),
        numerator: Number(cur.numerator ?? 0),
        denominator: Number(cur.denominator ?? 0),
      })
    } else if (prevHad && !curHad) {
      becameUncomputable.push({
        name,
        from: Number(prev.value),
        to: null,
        reason: String(cur?.reason ?? '不可算'),
        significant: true,
      })
    } else if (!prevHad && !curHad) {
      stillUncomputable.push({ name, reason: String(cur?.reason ?? prev?.reason ?? '不可算') })
    } else if (Number(prev.value) !== Number(cur.value)) {
      changed.push({ name, from: Number(prev.value), to: Number(cur.value) })
    }
  }

  const added = [...curMap.keys()].filter(name => !prevMap.has(name))
  const removed = [...prevMap.keys()].filter(name => !curMap.has(name))
  return {
    changed,
    became_computable: becameComputable,
    became_uncomputable: becameUncomputable,
    still_uncomputable: stillUncomputable,
    added,
    removed,
  }
}

/** 一个比例的人读形态：0.5 → 50%，null → 不可算。 */
function pct(value) {
  return value === null ? '不可算' : `${Math.round(Number(value) * 100)}%`
}

/**
 * 五类对比的人读文本。退化为不可算永远置顶并带警告标记。
 * @param {ReturnType<typeof diffIndicators>} diff
 * @param {{ previousDate?: string | null }} [options]
 */
export function renderDiff(diff, { previousDate } = {}) {
  const lines = []
  const header = previousDate ? `【与上一份快照（${previousDate}）对比】` : '【与上一份快照对比】'
  lines.push(header)

  if (diff.became_uncomputable.length > 0) {
    lines.push('⚠ 退化为不可算（数据不足以支撑结论，比数字下降更重要）：')
    for (const item of diff.became_uncomputable) {
      lines.push(`- ${item.name}：${pct(item.from)} → 不可算（${item.reason}）`)
    }
  }
  if (diff.became_computable.length > 0) {
    lines.push('变为可算（上一份为不可算，本份有值）：')
    for (const item of diff.became_computable) {
      lines.push(`- ${item.name}：不可算 → ${pct(item.to)}（分子 ${item.numerator} / 分母 ${item.denominator}）`)
    }
  }
  if (diff.changed.length > 0) {
    lines.push('数值变化：')
    for (const item of diff.changed) {
      lines.push(`- ${item.name}：${pct(item.from)} → ${pct(item.to)}`)
    }
  }
  if (diff.still_uncomputable.length > 0) {
    lines.push('持续不可算（两份均为 null）：')
    for (const item of diff.still_uncomputable) {
      lines.push(`- ${item.name}（${item.reason}）`)
    }
  }
  if (diff.added.length > 0) lines.push(`新增指标：${diff.added.join('、')}`)
  if (diff.removed.length > 0) lines.push(`消失指标：${diff.removed.join('、')}`)

  const quiet = diff.changed.length === 0
    && diff.became_computable.length === 0
    && diff.became_uncomputable.length === 0
    && diff.added.length === 0
    && diff.removed.length === 0
  if (quiet) lines.push('无变化（持续不可算的指标除外）')
  return lines.join('\n')
}
