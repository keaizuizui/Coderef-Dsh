/**
 * 架构汇报的「人话渲染器」（纯函数，无副作用）。
 *
 * 只做一件事：把健康分、分项检查结果和知识图谱数字，翻译成不懂代码的人
 * 也能看懂的 Markdown 汇报。不调用内核、不读文件、不 import 任何东西。
 *
 * 诚实边界：
 * - 证据不足就写「无法判断，因为缺 X」，绝不写成「差」或「0 分」；
 * - 没有检查过的方面就写「这次没检查」，不假装有分数；
 * - 所有数字必须来自入参，不臆造；
 * - 不出现 coderef_* 工具名，全部翻成人话；
 * - 不出现「权重」「口径」这类只有做评估的人才懂的黑话。
 */

/** 五个方面固定顺序。 */
const DIM_KEYS = Object.freeze(['structure', 'alignment', 'audit', 'governance', 'docs'])

/** 分项 id 的别名：评分卡里「审计发现」的 id 是 findings，我们对内叫 audit。 */
const DIM_ALIAS = Object.freeze({
  structure: 'structure',
  alignment: 'alignment',
  audit: 'audit',
  findings: 'audit',
  governance: 'governance',
  docs: 'docs',
  documentation: 'docs',
})

const STATE_LABEL = Object.freeze({
  good: '好',
  fair: '一般',
  poor: '差',
  unknown: '证据不足',
  missing: '证据不足',
})

/**
 * 每个方面的人话设定：名称、比喻、为什么值得关心。
 * 比喻要具体到非技术用户能立刻对上号。
 */
export const DIMENSION_PLAIN = Object.freeze({
  structure: Object.freeze({
    name: '代码结构',
    metaphor: '就像房间里的东西摆得顺不顺手——柜子有没有挡门、电线有没有缠成一团。',
    why: '结构乱了，改一处容易碰坏另一处。',
  }),
  alignment: Object.freeze({
    name: '架构对齐',
    metaphor: '就像照着图纸装修——有没有先定好图纸，实际有没有按图纸走。',
    why: '没有目标架构，就无从判断现状偏没偏。',
  }),
  audit: Object.freeze({
    name: '问题发现',
    metaphor: '就像体检报告——查出多少个需要治的问题，并且分清了轻重缓急。',
    why: '问题越重越多，越该先处理。',
  }),
  governance: Object.freeze({
    name: '治理闭环',
    metaphor: '就像待办清单——查出来的事有没有人认领、有没有按时做完。',
    why: '光发现问题不跟进，问题会一直堆着。',
  }),
  docs: Object.freeze({
    name: '文档覆盖',
    metaphor: '就像说明书——新来的人能不能照着它把项目跑起来。',
    why: '文档太少，交接和上手都会变难。',
  }),
})

/** @param {unknown} value @returns {boolean} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} 非空字符串，否则空串 */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** @param {unknown} value @returns {number} 有限数字，否则 NaN */
function toFinite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value)
    return Number.isFinite(num) ? num : NaN
  }
  return NaN
}

/** @param {string} text @returns {string} 保证以句号结尾 */
function ensureStop(text) {
  return /[。！？.!?]$/.test(text) ? text : `${text}。`
}

/**
 * 把评分卡里带工具名的 reason 翻成人话。
 * 例：「未定义目标架构，请先运行 coderef_target_arch_set」→「未定义目标架构」
 */
function humanizeReason(reason) {
  let text = asText(reason)
  if (!text) return ''
  // 整句「请先运行 coderef_xxx」直接删掉，避免出现操作指令味。
  text = text.replace(/[，,；;]?\s*请先运行\s*coderef_[a-z0-9_]+/gi, '')
  text = text.replace(/coderef_target_arch_set/gi, '目标架构设置')
  text = text.replace(/coderef_arch_audit/gi, '结构检查')
  text = text.replace(/coderef_arch_gap/gi, '架构对照')
  text = text.replace(/coderef_audit/gi, '问题扫描')
  text = text.replace(/coderef_gov_report/gi, '治理清单')
  text = text.replace(/coderef_docs/gi, '文档检查')
  // 兜底：任何漏网的 coderef_* 一律换成泛指说法。
  text = text.replace(/coderef_[a-z0-9_]+/gi, '相应的检查功能')
  return text.replace(/\s+/g, ' ').replace(/[，,；;]$/, '').trim()
}

/**
 * 判断一个方面的状态。
 * 关键：任何「拿不到分数」的情况都归到 unknown，绝不落到 poor。
 * @param {Record<string, unknown>|null} dim
 * @returns {'good'|'fair'|'poor'|'unknown'}
 */
function stateOf(dim) {
  if (!dim) return 'unknown'
  const rawStatus = asText(dim.status)
  if (rawStatus === 'unknown' || rawStatus === 'error' || rawStatus === 'not_applicable') {
    return 'unknown'
  }
  const score = toFinite(dim.score)
  if (!Number.isFinite(score)) return 'unknown'
  if (score >= 85) return 'good'
  if (score >= 60) return 'fair'
  return 'poor'
}

/**
 * 把入参里的分项数组整理成固定的五项（缺的补 null）。
 * @param {unknown} input
 * @returns {Array<{key: string, name: string, state: string, score: number, dim: Record<string, unknown>|null}>}
 */
function normalizeDimensions(input) {
  const list = Array.isArray(input)
    ? input
    : (isObject(input) ? Object.values(input) : [])
  /** @type {Map<string, Record<string, unknown>>} */
  const found = new Map()
  for (const item of list) {
    if (!isObject(item)) continue
    const rawId = asText(item.id) || asText(item.key)
    const key = DIM_ALIAS[rawId]
    if (!key) continue
    if (!found.has(key)) found.set(key, item)
  }
  return DIM_KEYS.map((key) => {
    const dim = found.get(key) || null
    return {
      key,
      name: DIMENSION_PLAIN[key].name,
      state: dim ? stateOf(dim) : 'missing',
      score: dim ? toFinite(dim.score) : NaN,
      dim,
    }
  })
}

/**
 * 一句话结论：把分数和评级翻译成人话，最多两行。
 * @param {Record<string, unknown>} health
 * @returns {string}
 */
function oneLineConclusion(health, noise = null) {
  const score = toFinite(health.score)
  const label = asText(health.score_label)
  const stale = health.data_stale === true
    ? '（注意：这次用的数据可能已经过期，最好重新检查一遍再下判断。）'
    : ''

  // 有降噪结论且真实高危为 0 时，不能照抄内核的「建议优先处理高危项」——
  // 那句话基于未过滤的原始计数，会把用户推去修误报。
  const filtered = noise !== null && Number.isFinite(noise.verifiedHigh)
  const tail = filtered && noise.verifiedHigh === 0 && noise.filtered > 0
    ? `分数来自原始检查计数，但逐条核实后 ${noise.filtered} 条是误报或建议项，没有真正要紧急处理的高危。`
    : label ? ensureStop(label) : '系统没有给出额外评价。'

  if (Number.isFinite(score)) {
    return `这个项目满分 100，这次拿到 ${score} 分。用一句人话说：${tail}${stale}`
  }
  if (health.audit_ran === false) {
    return `还没做过结构检查，所以这次打不了分——没检查不等于没问题。${stale}`
  }
  return `这次没有拿到可用的健康分，先不下结论。${stale}`
}

/**
 * 「你的项目现在长什么样」：用图谱和问题数讲规模。
 * @param {Record<string, unknown>} health
 * @returns {string}
 */
function overview(health, noise = null) {
  const kg = isObject(health.kg_stats) ? health.kg_stats : {}
  const nodes = toFinite(kg.node_count)
  const edges = toFinite(kg.edge_count)
  const parts = []

  if (Number.isFinite(nodes) && Number.isFinite(edges)) {
    parts.push(
      `系统把项目拆成了 ${nodes} 个模块，并记下了它们之间 ${edges} 条依赖关系。`
      + '模块越多、依赖越密，通常代表项目越大越复杂，动一处越要小心。',
    )
  } else if (Number.isFinite(nodes)) {
    parts.push(`系统把项目拆成了 ${nodes} 个模块；至于它们之间怎么连，这次没有统计到。`)
  } else if (Number.isFinite(edges)) {
    parts.push(`系统记录到 ${edges} 条模块之间的依赖关系；一共多少个模块，这次没有统计到。`)
  } else {
    parts.push('这次没有拿到项目结构图，暂时说不清有多少模块、彼此怎么连。')
  }

  const total = toFinite(health.findings_count)
  const tally = isObject(health.tally) ? health.tally : {}
  const hi = toFinite(tally.high)
  const mid = toFinite(tally.medium)
  const lo = toFinite(tally.low)
  if (Number.isFinite(total)) {
    if (Number.isFinite(hi) && Number.isFinite(mid) && Number.isFinite(lo)) {
      parts.push(`在这套结构上，这次一共查出 ${total} 个问题：高危 ${hi} 个、中危 ${mid} 个、低危 ${lo} 个。`)
    } else {
      parts.push(`在这套结构上，这次一共查出 ${total} 个问题。`)
    }
    // 这三档是内核的原始分级，含逐条核实过的误报。不说清楚的话，
    // 「高危 4 个」会和下面「需要你拍板的 0 条」正面打架。
    if (noise !== null && Number.isFinite(noise.filtered) && noise.filtered > 0) {
      const rest = Number.isFinite(noise.verifiedHigh)
        ? `真正要处理的高危是 ${noise.verifiedHigh} 条。`
        : '真正要处理的条数见技术汇报。'
      parts.push(`注意：上面是原始计数，其中 ${noise.filtered} 条逐条核实后是误报或建议项，${rest}`)
    }
  }

  if (health.data_stale === true) {
    parts.push('提醒一句：这次用的检查数据已经有点旧了，结论仅供参考。')
  }
  return parts.join('')
}

/**
 * 一行的「这意味着什么」。
 * @param {{key: string, name: string, state: string, score: number, dim: Record<string, unknown>|null}} item
 * @returns {string}
 */
function describe(item) {
  const info = DIMENSION_PLAIN[item.key]
  if (item.state === 'missing') {
    return '这次没检查——系统没有拿到这个方面的结果，所以无法判断。'
  }
  if (item.state === 'unknown') {
    const reason = humanizeReason(item.dim && item.dim.reason)
    const why = reason || '这次没有拿到这项检查的结果'
    return `无法判断，因为${why}。${info.why}`
  }
  if (item.state === 'good') {
    return `${info.metaphor}这次拿到 ${item.score} 分，属于好。`
  }
  if (item.state === 'fair') {
    return `${info.metaphor}这次拿到 ${item.score} 分，算一般，能用但还有提升空间。`
  }
  return `${info.metaphor}这次只拿到 ${item.score} 分，偏低，值得优先看一看。`
}

/**
 * 「这次没检查」的方面：只说明事实，不给用户派决定。
 *
 * 「现在是否补做这项检查」不是用户要拍板的事，那是系统自己没做——
 * 写成「你要决定」会让用户以为自己欠了一堆决策，而实际上他手上什么都没有。
 * @param {{key: string, name: string, state: string, dim: Record<string, unknown>|null}} item
 * @returns {string}
 */
function gapText(item) {
  if (item.state === 'missing') {
    return `「${item.name}」这次没检查，所以对它没有任何结论。`
  }
  const reason = humanizeReason(item.dim && item.dim.reason)
  return reason
    ? `「${item.name}」这次没检查出结论（${reason}）。`
    : `「${item.name}」这次没拿到检查结果，所以对它没有任何结论。`
}

/**
 * 分数偏低：这是有结论的（不是盲区），但也不构成「要你拍板」。
 * 建议措辞代替决策措辞，避免和「需要你拍板」的条数搅在一起。
 * @param {{name: string, score: number}} item
 * @returns {string}
 */
function lowScoreText(item) {
  return `「${item.name}」只有 ${item.score} 分，偏低，建议这次集中修它，别再往后拖。`
}

/**
 * 「如果只做一件事」：按确定性优先级挑一件。
 *
 * 降噪优先：技术汇报已经逐条核实过的误报，不能再在这里被当成「要处理的高危」。
 * 两份报告对同一批发现给出相反建议，用户会去修误报，白干。
 * @param {Record<string, unknown>} health
 * @param {Array<{key: string, name: string, state: string, score: number}>} dims
 * @param {{filtered?: number, verifiedHigh?: number}|null} [noise] 降噪结论
 * @returns {string}
 */
function oneThing(health, dims, noise = null) {
  const tally = isObject(health.tally) ? health.tally : {}
  const severities = [['high', '高危'], ['medium', '中危'], ['low', '低危']]

  // 有降噪结论时：真实高危为 0 就明说「没有要先修的高危」，不再按原始 tally 指路。
  if (noise !== null && Number.isFinite(noise.verifiedHigh)) {
    if (noise.verifiedHigh === 0) {
      // 落到下一档：最低分维度 / 总问题数
    } else {
      return `先处理这 ${noise.verifiedHigh} 个高危问题——已经排除误报，剩下的都是真问题。`
    }
  } else {
    for (const [key, label] of severities) {
      const count = toFinite(tally[key])
      if (Number.isFinite(count) && count > 0) {
        return `先处理这 ${count} 个${label}问题——清单已经摆在这儿，先解决它们最划算（注意：尚未逐条排除误报，详见技术汇报）。`
      }
    }
  }

  const scored = dims.filter((item) => Number.isFinite(item.score) && item.state !== 'unknown')
  if (scored.length > 0) {
    const worst = scored.reduce((a, b) => (b.score < a.score ? b : a))
    if (worst.score < 85) {
      return `先补「${worst.name}」这一块（现在只有 ${worst.score} 分），它是目前最弱的一环。`
    }
  }

  const total = toFinite(health.findings_count)
  if (Number.isFinite(total) && total > 0) {
    return `先把已经发现的 ${total} 个问题过一遍，挑最要紧的处理。`
  }

  const gap = dims.find((item) => item.state === 'unknown' || item.state === 'missing')
  if (gap) {
    return `先把「${gap.name}」这项检查补上——不补的话它一直是盲区，你没法知道这块到底好不好。`
  }

  return '先跑一次结构检查，把项目的基本情况摸清楚，再谈优化。'
}

/**
 * 渲染一份给非技术人员看的架构汇报。
 *
 * @param {Record<string, unknown>} [health] `coderef_interpret(action=health)` 的返回体
 * @param {Array<Record<string, unknown>>|Record<string, Record<string, unknown>>} [dimensions] 评分卡分项
 * @param {Record<string, unknown>} [meta] 可选元信息（如 project）
 * @returns {string} Markdown
 */
export function renderArchReport(health, dimensions = [], meta = {}) {
  const safeHealth = isObject(health) ? health : {}
  const safeMeta = isObject(meta) ? meta : {}
  const dims = normalizeDimensions(dimensions)
  const project = asText(safeMeta.project)
  const noiseParam = isObject(safeMeta.noise) ? safeMeta.noise : null

  const lines = ['# 架构汇报（给不懂代码的人看）', '']
  if (project) {
    lines.push(`> 项目：${project}`, '')
  }

  lines.push('## 一句话结论', '')
  lines.push(oneLineConclusion(safeHealth, noiseParam), '')

  lines.push('## 你的项目现在长什么样', '')
  lines.push(overview(safeHealth, noiseParam), '')

  lines.push('## 五个方面分别怎么样', '')
  lines.push('| 方面 | 状态 | 这意味着什么 |')
  lines.push('|---|---|---|')
  for (const item of dims) {
    lines.push(`| ${item.name} | ${STATE_LABEL[item.state]} | ${describe(item)} |`)
  }
  lines.push('')

  // 「需要你拍板的」只能有同一个判据：技术汇报逐条核实后剩下的真问题。
  // 那个数由 assemble 用 classifyFindings 的 mustDecide 算出来，经 meta.noise.verifiedHigh
  // 传进来（mustDecide 的定义就是 high/critical/blocker，两者恒等）。
  // 以前这里自己另立一套（没检查 + 证据不足 + 低分），于是同一份报告里
  // 架构说「需要你拍板 5 条」（其实全是没检查的方面），技术说「0 条」。
  const verifiedHigh = noiseParam !== null && Number.isFinite(noiseParam.verifiedHigh)
    ? Math.trunc(noiseParam.verifiedHigh)
    : null
  // auto 下不能写「需要你拍板」——报告本身没有确认按钮，这句话只会让人以为
  // 有一批决定在等他，进而让 AI 觉得「应该去问」。改说「我按判定要处理的」。
  const askHuman = noiseParam === null || noiseParam.askHuman !== false
  const heading = askHuman ? '需要你拍板的' : '我按判定要处理的'
  lines.push(verifiedHigh === null ? `## ${heading}` : `## ${heading}（${verifiedHigh} 条）`, '')
  if (verifiedHigh === null) {
    lines.push(askHuman
      ? '这次没有拿到逐条核实的结论，有几件要你拍板以下方「技术汇报」的说法为准。'
      : '这次没有拿到逐条核实的结论，下面「技术汇报」会说明哪几件我按判定处理。')
  } else if (verifiedHigh === 0) {
    lines.push(askHuman
      ? '这次没有需要你拍板的事——逐条核实后没有剩下的真问题。'
      : '这次没有需要你决定的事——逐条核实后没有剩下的真问题。')
  } else {
    lines.push(askHuman
      ? `有 ${verifiedHigh} 件要你拿主意，逐条写在下面的「技术汇报」里，那儿写清了每件该怎么办。`
      : `有 ${verifiedHigh} 件我按判定要处理，逐条写在下面的「技术汇报」里，那儿写清了每件该怎么办。`)
  }
  lines.push('')

  // 没检查 ≠ 没问题，也 ≠ 要你拍板：如实说「没有结论」就够了。
  const gaps = dims.filter((item) => item.state === 'missing' || item.state === 'unknown')
  lines.push(`## 这次没检查的方面（${gaps.length} 个）`, '')
  if (gaps.length === 0) {
    lines.push('五个方面这次都拿到了结果，没有盲区。')
  } else {
    lines.push('下面这些方面这次没拿到结果，所以没有结论——既不能说「好」，也不能说「差」：')
    for (const item of gaps) lines.push(`- ${gapText(item)}`)
  }
  lines.push('')

  // 低分是有结论的方面，单独说建议；它不计入上面的拍板条数，否则两份汇报又对不上。
  const lowScored = dims.filter((item) => item.state === 'poor')
  if (lowScored.length > 0) {
    lines.push('## 分数偏低、值得先动手的方面', '')
    for (const item of lowScored) lines.push(`- ${lowScoreText(item)}`)
    lines.push('')
  }

  lines.push('## 如果只做一件事', '')
  lines.push(oneThing(safeHealth, dims, isObject(safeMeta.noise) ? safeMeta.noise : null), '')

  return lines.join('\n')
}
