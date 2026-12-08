/**
 * 创新传播：从人话报告的 findings 里挖「值得全面推行的做法」。
 *
 * 为什么数据源是报告而不是重新扫代码（这是用户纠正过的方向）：
 *
 *   一条 finding 自带 `suggestion`，它描述的就是「这里该引入什么做法」。
 *   同一条建议出现 1185 次，意思不是「有 1185 个独立的 bug」，
 *   而是**同一个做法需要在 1185 个地方落地** —— 那就是「传播」。
 *
 *   所以本模块不做新的代码分析，只做**聚合**：
 *   把 1578 条零散建议，收成几项可推行的做法，按覆盖面排序。
 *   这样报告说什么，这里只能说什么（同源），且零额外 LLM 成本。
 *
 * 反过来说：把「重复 1185 次」逐条列给用户是没用的，
 * 他要的是「这一项该全面推行，不是一个个改」。
 */

/** 一条建议出现多少次才算「该全面推行」，而不是零星修补。 */
const DEFAULT_GLOBAL_THRESHOLD = 20

/** 最多报几项，避免把注入预算烧光。 */
const MAX_OPPORTUNITIES = 5

/** 建议文本归一化：不同 finding 的同一做法，去掉路径/数字噪声后应归到一起。 */
function normalize(suggestion) {
  return String(suggestion)
    .trim()
    // 去掉具体路径与引号里的具体名字：`'.agents\x' 目录` → `目录`
    .replace(/'[^']*'/g, '')
    .replace(/"[^"]*"/g, '')
    .replace(/`[^`]*`/g, '')
    // 去掉数字，避免「3 个文件」「1185 处」把同一条拆成多条
    .replace(/\d+/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 归一化后可能变成空串（建议全靠具体名字才有意义），那就退回原文。 */
function keyOf(finding) {
  const raw = typeof finding?.suggestion === 'string' ? finding.suggestion.trim() : ''
  if (raw.length === 0) return ''
  const norm = normalize(raw)
  return norm.length >= 4 ? norm : raw
}

/** 取一条建议的「人话动作」：优先用原文，太长就截断。 */
function actionOf(finding) {
  const raw = typeof finding?.suggestion === 'string' ? finding.suggestion.trim() : ''
  const chars = Array.from(raw)
  return chars.length <= 40 ? raw : chars.slice(0, 39).join('') + '…'
}

/**
 * @param {any} report report-probe 的 status()，或直接给 findings 数组
 * @param {{ globalThreshold?: number }} [options]
 * @returns {{
 *   state: 'ok' | 'attention' | 'unknown',
 *   summary: string,
 *   opportunities: Array<{ action: string, count: number, category: string }>,
 *   total: number,
 *   globalCount: number,
 * }}
 */
export function mineInnovation(report, options = {}) {
  const threshold = Number(options.globalThreshold ?? DEFAULT_GLOBAL_THRESHOLD) || DEFAULT_GLOBAL_THRESHOLD

  // 接受两种输入：probe 的 status（带 findings），或直接一个 findings 数组。
  let findings = []
  if (Array.isArray(report)) findings = report
  else if (Array.isArray(report?.findings)) findings = report.findings
  else if (Array.isArray(report?.top) || Array.isArray(report?.discuss)) {
    // probe 的 status 只带了降噪后的 top，那就用能拿到的部分
    findings = [...(report.top ?? []), ...(report.discuss ?? [])]
  }

  const usable = findings.filter(item => item !== null && typeof item === 'object')
  if (usable.length === 0) {
    return {
      state: 'unknown',
      summary: '还没出报告，不知道有没有要整体改的',
      opportunities: [],
      total: 0,
      globalCount: 0,
    }
  }

  // 归一化后聚合。同一做法出现次数 = 它要落地的规模。
  /** @type {Map<string, { action: string, count: number, category: string }>} */
  const buckets = new Map()
  for (const finding of usable) {
    const key = keyOf(finding)
    if (key.length === 0) continue
    const existing = buckets.get(key)
    if (existing !== undefined) {
      existing.count += 1
      continue
    }
    buckets.set(key, {
      action: actionOf(finding),
      count: 1,
      category: typeof finding.category === 'string' ? finding.category : '',
    })
  }

  const all = [...buckets.values()].sort((a, b) => b.count - a.count)
  // 有 findings 但一条建议都没提取出来（字段缺失/全是空串），
  // 等于没有材料——不能说成「零星修补」，那会被读成「分析过且没问题」。
  if (all.length === 0) {
    return {
      state: 'unknown',
      summary: '报告里没留下可用的改进建议，没法判断',
      opportunities: [],
      total: 0,
      globalCount: 0,
    }
  }
  const global = all.filter(item => item.count >= threshold)
  const opportunities = (global.length > 0 ? global : all).slice(0, MAX_OPPORTUNITIES)

  if (global.length > 0) {
    const head = global[0]
    return {
      state: 'attention',
      // 说人话三件事：有多普遍（到处都是）、该怎么办（一次解决，别逐个修）、最普遍的是哪件。
      // 不给具体「20 处」这种内部门槛——用户不知道为什么是 20，写了只会造成困惑。
      summary: global.length === 1
        ? `有 1 件事在项目里到处都是，建议一次解决而不是逐个改：${head.action}`
        : `有 ${global.length} 件事在项目里到处都是，建议一次解决而不是逐个改，最普遍的是${head.action}`,
      opportunities,
      total: all.length,
      globalCount: global.length,
    }
  }

  // 没有一项够得上「全面推行」：那就是零星修补，不算传播机会。
  // 「零星修补」「不足 20 处」都是内部话术，换成「挺整齐」「没有要整体改的」。
  return {
    state: 'ok',
    summary: all.length === 1
      ? '这项目整体挺整齐，只有 1 处能小改一下'
      : `这项目整体挺整齐，${all.length} 处小毛病，都不用整体改`,
    opportunities,
    total: all.length,
    globalCount: 0,
  }
}
