/**
 * 技术汇报的人话渲染器（纯函数）。
 *
 * 只做一件事：把审计 findings 翻译成「不懂代码的人也能看懂」的 Markdown。
 *
 * 核心原则：不靠 LLM 编人话，靠「规则 → 人话」的确定性映射。
 * - 先扔掉噪音：明确告诉用户哪些是误报 / 建议，不用管；
 * - 按「你要做什么」分类，不按严重度堆表格；
 * - 每条固定三问：这是什么意思 / 为什么重要 / 你需要做什么（含推荐项）；
 * - 最后给「如果只做一件事」。
 *
 * 诚实边界：
 * - 数字全部来自输入，绝不臆造；
 * - 没有 mustDecide 时明说「没有需要你拍板的事」，不编问题；
 * - 输出不残留 [RULE-ID] 这类原始规则编号；
 * - 空输入不崩溃，给明确文案。
 *
 * 只 import 共享的误报清单与纯函数，不读写文件，无副作用。
 *
 * 误报判定：默认用发布物里的种子表（`known-false-positives.js`）；调用方通过
 * `fpMatcher` 传入项目自己的 `fp-store` 时，以它为准（种子作为兜底）。
 * 这里只调 matcher 的方法，不直接读盘——报告渲染仍是纯函数。
 */

/** 已知误报规则清单来自共享真源，避免报告/巡检/模型侧各维护一份。 */
import {
  FP_LABELS,
  KNOWN_FALSE_POSITIVES,
  isKnownFalsePositiveRule,
  ruleIdOfTitle,
} from './known-false-positives.js'

export { KNOWN_FALSE_POSITIVES } from './known-false-positives.js'

// 单条规则的人话剧本。键是去掉方括号后的规则 ID。
const RULE_PLAYBOOK = Object.freeze({
  'MAT-CI-01': {
    title: '改完代码后只能靠人工检查',
    metaphor: '现在改完代码没有自动跑一遍的流程，像开车没有仪表盘，全靠人肉看一眼。',
    why: '小问题容易漏到线上，等用户发现再修，代价通常更大。',
    options: [
      { label: '加一条最简的自动检查，每次提交自动跑测试', work: '小', effect: '明显减少漏检', recommended: true },
      { label: '暂时继续人工检查', work: '无', effect: '风险继续存在' },
    ],
  },
  'MAT-CFG-01': {
    title: '敏感配置散落在代码里，容易泄露',
    metaphor: '把家里钥匙直接插在门上，等于把密码写在便利贴上。',
    why: '密钥一旦提交进代码仓库，任何能看到代码的人都能拿去用。',
    options: [
      { label: '把密钥挪到环境变量或配置中心', work: '中等', effect: '一次性堵住泄露口', recommended: true },
      { label: '先记录待办，下一轮再改', work: '无', effect: '泄露风险继续存在' },
    ],
  },
  'MAT-DEP-01': {
    title: '别人拿到项目不知道怎么装依赖',
    metaphor: '像给朋友一份菜谱，却没写要买哪些食材。',
    why: '换台电脑或换个人接手，环境装不起来，项目就跑不起来。',
    options: [
      { label: '补一份依赖清单', work: '小', effect: '谁都能照着一次装好', recommended: true },
      { label: '口头交代依赖', work: '无', effect: '容易漏、交接易出错' },
    ],
  },
  'MAT-MON-01': {
    title: '出问题时没有任何记录可查',
    metaphor: '家里没装监控，东西丢了只能靠回忆。',
    why: '线上出错时无法定位是哪一步、哪个用户出的问题。',
    options: [
      { label: '加上基础日志，关键操作记一笔', work: '小', effect: '出问题能追溯', recommended: true },
      { label: '出问题再临时加', work: '无', effect: '排查依旧困难' },
    ],
  },
  'MAT-TEST-01': {
    title: '改动代码后没有自动检查，全靠手点',
    metaphor: '每次开车前不检查刹车，直接上路。',
    why: '改 A 功能时不小心弄坏 B 功能，没人会发现。',
    options: [
      { label: '先为核心流程写几条测试', work: '中等', effect: '关键路径有保障', recommended: true },
      { label: '继续手工验证', work: '无', effect: '回归问题容易漏' },
    ],
  },
})

// 按类别兜底的人话剧本（规则 ID 未收录时使用）。
const CATEGORY_PLAYBOOK = Object.freeze({
  security: {
    metaphor: '相当于家门没锁好，懂行的人能推门进来。',
    why: '被利用后可能丢数据、被篡改，甚至影响真实用户。',
    options: [
      { label: '这次就修掉这个入口', work: '中等', effect: '直接堵住风险', recommended: true },
      { label: '先记下来，排期处理', work: '无', effect: '风险继续暴露' },
    ],
  },
  config: {
    metaphor: '像把重要设置随手写在便签上，谁路过都能看到。',
    why: '配置不当会让项目在换环境时跑不起来，或泄露敏感信息。',
    options: [
      { label: '按标准做法整理配置', work: '小', effect: '环境可复现、信息更安全', recommended: true },
      { label: '维持现状，出问题再说', work: '无', effect: '隐患继续存在' },
    ],
  },
  deps: {
    metaphor: '像盖房子没列材料清单，换个人施工就抓瞎。',
    why: '换环境或交接时依赖装不齐，项目直接跑不起来。',
    options: [
      { label: '补齐依赖清单并锁定版本', work: '小', effect: '环境稳定可复现', recommended: true },
      { label: '先不处理', work: '无', effect: '交接和环境问题继续存在' },
    ],
  },
  cicd: {
    metaphor: '像工厂没有自动质检线，每件产品都靠人眼看。',
    why: '改动缺自动验证，问题容易漏到用户手里。',
    options: [
      { label: '接入最简的自动检查流程', work: '中等', effect: '每次改动都有兜底', recommended: true },
      { label: '继续人工把关', work: '无', effect: '漏检风险继续存在' },
    ],
  },
  monitoring: {
    metaphor: '像家里没装监控，出了问题只能凭印象复盘。',
    why: '线上异常无法定位，排查时间长、影响面大。',
    options: [
      { label: '补上基础日志和错误记录', work: '小', effect: '问题可追溯', recommended: true },
      { label: '出事再补', work: '无', effect: '排查依旧被动' },
    ],
  },
  testing: {
    metaphor: '像出门不检查门窗，回来才发现问题。',
    why: '没有测试兜底，改一处可能悄悄弄坏另一处。',
    options: [
      { label: '先覆盖核心流程的测试', work: '中等', effect: '关键功能有保障', recommended: true },
      { label: '继续手工验证', work: '无', effect: '回归问题容易漏' },
    ],
  },
  quality: {
    metaphor: '像两个人用不同格式写同一份文件，合起来就乱。',
    why: '缺少统一的代码规范，维护成本会随人数上升。',
    options: [
      { label: '引入基础格式化 / 检查工具', work: '小', effect: '代码风格统一', recommended: true },
      { label: '维持现状', work: '无', effect: '维护成本继续累积' },
    ],
  },
  doc_coverage: {
    metaphor: '像买了电器却没有说明书，新来的人只能猜。',
    why: '文档缺失会让交接和上手变慢。',
    options: [
      { label: '先补核心模块的说明', work: '中等', effect: '新人能快速上手', recommended: true },
      { label: '以后有空再补', work: '无', effect: '交接成本继续存在' },
    ],
  },
})

const DEFAULT_PLAYBOOK = Object.freeze({
  metaphor: '这是一处需要留意的隐患，平时不显眼，出事时影响不小。',
  why: '不处理的话，问题会在关键时刻冒出来，处理成本更高。',
  options: [
    { label: '现在安排人手处理掉', work: '视情况', effect: '直接消除这个隐患', recommended: true },
    { label: '先记进待办，排期处理', work: '无', effect: '隐患继续存在' },
  ],
})

const SEVERITY_DECIDE = new Set(['critical', 'blocker', 'high'])
const SEVERITY_IGNORE = new Set(['info', 'low'])
const KIND_IGNORE = new Set(['suggestion', 'advice'])

/** @param {unknown} value @returns {string} 去空白后的字符串，否则空串 */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** 去掉标题里的 [RULE-ID] 前缀与 - warn / - fail 尾巴，得到可读短标签。 */
function labelOf(title) {
  let text = asText(title)
  text = text.replace(/^\s*\[[A-Za-z0-9][A-Za-z0-9-]*\]\s*/, '')
  text = text.replace(/\s*-\s*(fail|warn|pass|ok|info)\s*$/i, '')
  return text.trim()
}

/** 「项目没有 docs/ 目录」这类集成检查项：是建议，不是缺陷。 */
function isKnownSuggestion(finding) {
  const text = `${asText(finding.title)} ${asText(finding.detail)}`
  return /没有\s*docs\s*\/?\s*目录|docs\s*\/\s*目录/.test(text) && finding.tool === 'integ'
}

/**
 * 误报匹配器的形状（由 `fp-store.js` 的 createFpMatcher 提供）。
 * 只约束用到的方法，tech-plain 不 import fp-store，避免把读盘塞进渲染器。
 *
 * @typedef {{
 *   match: (finding: any) => any | null,
 *   expiredMatch: (finding: any) => any | null,
 *   expired?: any[],
 * }} FpMatcher
 */

/** @param {unknown} matcher @returns {FpMatcher | null} */
function asMatcher(matcher) {
  return matcher !== null && typeof matcher === 'object' && typeof matcher.match === 'function'
    ? /** @type {FpMatcher} */ (matcher)
    : null
}

/** 该条是否被生效的误报条目覆盖（项目登记优先，种子兜底）。 */
function matchedFpEntry(finding, matcher) {
  const fp = asMatcher(matcher)
  if (fp === null) return null
  try {
    return fp.match(finding) ?? null
  } catch {
    // 匹配器内部读源码失败只会返回 null；真抛错时宁可不抑制。
    return null
  }
}

/** 该条是否命中一条**已过期**的登记（只标注、不过滤）。 */
function matchedExpiredEntry(finding, matcher) {
  const fp = asMatcher(matcher)
  if (fp === null || typeof fp.expiredMatch !== 'function') return null
  try {
    return fp.expiredMatch(finding) ?? null
  } catch {
    return null
  }
}

/** 该条是否应被扔进「不用你管」。 */
function isIgnorable(finding, matcher = null) {
  const ruleId = ruleIdOfTitle(finding.title)
  if (isKnownFalsePositiveRule(ruleId)) return true
  if (matchedFpEntry(finding, matcher) !== null) return true
  if (isKnownSuggestion(finding)) return true
  if (SEVERITY_IGNORE.has(asText(finding.severity))) return true
  if (KIND_IGNORE.has(asText(finding.kind))) return true
  return false
}

/**
 * 把 findings 分成「要不要你管」三类。
 *
 * @param {Array<Record<string, unknown>>} findings
 * @param {FpMatcher | null} [matcher] 项目误报登记表；不传则只用发布物种子
 * @returns {{ mustDecide: object[], discuss: object[], ignore: object[], expired: object[], stats: { total: number, ignoreCount: number, mustDecideCount: number, discussCount: number, filteredRatio: number, expiredCount: number } }}
 */
export function classifyFindings(findings, matcher = null) {
  const list = Array.isArray(findings) ? findings.filter((item) => item && typeof item === 'object') : []

  const mustDecide = []
  const discuss = []
  const ignore = []
  const expired = []

  for (const finding of list) {
    if (isIgnorable(finding, matcher)) {
      ignore.push(finding)
      continue
    }
    // 过期登记不参与过滤：条目照常列出，只加「等你复核」的标注。
    if (matchedExpiredEntry(finding, matcher) !== null) expired.push(finding)
    const severity = asText(finding.severity)
    if (SEVERITY_DECIDE.has(severity)) {
      mustDecide.push(finding)
    } else {
      // medium 以及任何未明确归类的残余，都放进「可以商量」。
      discuss.push(finding)
    }
  }

  const total = list.length
  const stats = {
    total,
    ignoreCount: ignore.length,
    mustDecideCount: mustDecide.length,
    discussCount: discuss.length,
    filteredRatio: total === 0 ? 0 : Math.round((ignore.length / total) * 100) / 100,
    expiredCount: expired.length,
  }

  return { mustDecide, discuss, ignore, expired, stats }
}

/**
 * 由三分类结果算出「唯一口径」的计数。
 *
 * 为什么要把这堆数字收在一个函数里：同一份审计数据以前被数了三遍，
 * 解法各不相同——侧栏那句结论数的是内核原始分级（high / medium / low，
 * 含已核实误报），报告的标题段数的是逐条降噪后的三分类。于是同一份
 * 20 条数据，侧栏说「4 件误报 + 15 件不急」（加起来 19，少了一条低危），
 * 而报告说「15 条不用管 + 5 条要关注」（加起来 20）。更糟的是两个「15」
 * 不是同一批：侧栏的 15 条不含那 4 条误报，报告的 15 条含 4 条误报。
 * 用户没法判断哪句可信，只会认为这套检查在瞎报。
 *
 * 不变量：total === ignore + attention，且 ignore === falsePositive + suggestion。
 * 任何一处报数字都必须走这个函数，相加必须等于总数，不再允许各算一套。
 *
 * @param {object[]} mustDecide
 * @param {object[]} discuss
 * @param {object[]} ignore
 * @param {FpMatcher | null} [matcher]
 */
function tallyOf(mustDecide, discuss, ignore, matcher = null) {
  let falsePositive = 0
  for (const finding of ignore) {
    const ruleId = ruleIdOfTitle(finding.title)
    if (isKnownFalsePositiveRule(ruleId) || matchedFpEntry(finding, matcher) !== null) {
      falsePositive += 1
    }
  }
  return {
    total: mustDecide.length + discuss.length + ignore.length,
    // 「不用你管」= 误报 + 建议项（如「建议加装」类检查、info/low 之类的告知项）
    ignore: ignore.length,
    // 「要你关注」= 需要拍板 + 可以商量
    attention: mustDecide.length + discuss.length,
    mustDecide: mustDecide.length,
    discuss: discuss.length,
    falsePositive,
    suggestion: ignore.length - falsePositive,
  }
}

/**
 * 对外暴露的统一计数口：侧栏、报告、明细都从这里取数。
 * @param {Array<Record<string, unknown>>} findings
 * @param {FpMatcher | null} [matcher]
 * @returns {{ total: number, ignore: number, attention: number, mustDecide: number, discuss: number, falsePositive: number, suggestion: number }}
 */
export function auditTally(findings, matcher = null) {
  const { mustDecide, discuss, ignore } = classifyFindings(findings, matcher)
  return tallyOf(mustDecide, discuss, ignore, matcher)
}

/** @param {unknown} value @returns {boolean} 非负整数 */
function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && Math.trunc(value) === value
}

/**
 * 侧栏「常驻审计」那一行的人话结论。
 *
 * 和报告标题段共用 auditTally 的数，所以两处永远是同一个口径：
 * 「不用管 + 要关注 = 全部」，任何一处相加都对得上总数。
 *
 * 传进来的计数对不上（ignore + attention ≠ total）时返回空串，
 * 由调用方退回原结论——宁可不说话，也不报一组合不拢的数。
 *
 * @param {{ total?: unknown, ignore?: unknown, attention?: unknown, falsePositive?: unknown }} tally
 * @returns {string} 不超过 60 字；拿不到可信计数时为空串
 */
export function auditOneLine(tally, askHuman = true) {
  if (tally === null || typeof tally !== 'object') return ''
  const { total, ignore, attention, falsePositive } = tally
  if (!isCount(total) || !isCount(ignore) || !isCount(attention)) return ''
  if (ignore + attention !== total) return ''
  if (!isCount(falsePositive) || falsePositive > ignore) return ''

  if (total === 0) return '这次没发现问题'
  if (attention === 0) return `${total} 条查完了：${ignore} 条是误报或建议，没有要你动手的`
  // auto：不问人。原来这里写「N 条要你拿主意。想看那 N 条吗？」——
  // 侧栏和注入都带着这句话进模型上下文，模型读到的信号是「有人在等我决定」，
  // 于是它去调 ask_user_question 问「先办哪件」。而人根本没打算决定。
  if (!askHuman) {
    return `${total} 条里 ${ignore} 条不用管，${attention} 条我按判定处理（明细在报告里）`
  }
  if (ignore === 0) return `${total} 条都要你拿主意，去报告里看是哪几件`
  const fp = falsePositive > 0 ? `（其中误报 ${falsePositive} 条）` : ''
  return `${total} 条里 ${ignore} 条不用你管${fp}，${attention} 条要你拿主意。想看那 ${attention} 条吗？`
}

/** 误报 + 建议的拆解：让「15 条不用你管」自己能对上 4 + 11。 */
function ignoreBreakdown(tally) {
  const parts = []
  if (tally.falsePositive > 0) parts.push(`误报 ${tally.falsePositive}`)
  if (tally.suggestion > 0) parts.push(`建议 ${tally.suggestion}`)
  return parts.length > 0 ? `（${parts.join(' + ')}）` : ''
}

/** 选出一条 finding 的人话剧本。 */
function playbookOf(finding) {
  const ruleId = ruleIdOfTitle(finding.title)
  if (ruleId && Object.prototype.hasOwnProperty.call(RULE_PLAYBOOK, ruleId)) {
    return RULE_PLAYBOOK[ruleId]
  }
  const category = asText(finding.category)
  if (category && Object.prototype.hasOwnProperty.call(CATEGORY_PLAYBOOK, category)) {
    return CATEGORY_PLAYBOOK[category]
  }
  return DEFAULT_PLAYBOOK
}

/** 人话标题：优先用剧本标题，否则用去掉编号的可读标题。 */
function humanTitleOf(finding) {
  const playbook = playbookOf(finding)
  if (playbook.title) return playbook.title
  const label = labelOf(finding.title)
  return label || '一处需要注意的问题'
}

/** 为什么重要：剧本没有单独 why 时，用 title 兜底拼一句。 */
function whyOf(finding, playbook) {
  if (playbook.why) return playbook.why
  const label = labelOf(finding.title) || '这个问题'
  return `不处理「${label}」的话，问题会在关键时刻冒出来，处理成本更高。`
}

/** 渲染一条问题的「三问」正文。 */
function renderFindingBlock(finding, index, matcher = null) {
  const playbook = playbookOf(finding)
  const title = humanTitleOf(finding)
  const lines = []
  lines.push(`### 问题 ${index}：${title}`)
  lines.push('')
  lines.push(`**这是什么意思？** ${playbook.metaphor}`)
  lines.push('')
  lines.push(`**为什么重要？** ${whyOf(finding, playbook)}`)
  const expiredEntry = matchedExpiredEntry(finding, matcher)
  if (expiredEntry !== null) {
    lines.push('')
    lines.push(
      `**为什么还列出来？** 这处曾被登记为误报（\`${expiredEntry.id ?? '?'}\`），`
      + '但登记已过期，等你复核；本次仍按问题列出，没有按误报过滤。',
    )
  }
  lines.push('')
  lines.push('**你需要做什么？**')
  const options = Array.isArray(playbook.options) && playbook.options.length
    ? playbook.options
    : DEFAULT_PLAYBOOK.options
  options.forEach((option) => {
    const star = option.recommended ? '⭐ ' : ''
    lines.push(`- ${star}选项：${option.label}（工作量 ${option.work}，效果 ${option.effect}）`)
  })
  return lines.join('\n')
}

/** 渲染「先说不用你管的」段。 */
function renderIgnoreSection(ignore, matcher = null) {
  const lines = ['## 先说不用你管的', '']
  if (ignore.length === 0) {
    lines.push('- 这次没有被判定为误报或建议的条目。')
    return lines.join('\n')
  }

  // 误报按「条目 + 规则」分组；其余建议项合并成一条。
  const fpGroups = new Map()
  const suggestionLabels = []
  for (const finding of ignore) {
    const ruleId = ruleIdOfTitle(finding.title)
    const entry = matchedFpEntry(finding, matcher)
    if (isKnownFalsePositiveRule(ruleId) || entry !== null) {
      const label = FP_LABELS[ruleId] || labelOf(finding.title) || entry?.rule_id || ruleId
      const reason = asText(entry?.reason) || KNOWN_FALSE_POSITIVES[ruleId] || '已登记为误报。'
      const key = entry !== null ? String(entry.id ?? label) : `seed:${ruleId}`
      if (!fpGroups.has(key)) fpGroups.set(key, { count: 0, reason, label })
      fpGroups.get(key).count += 1
    } else {
      const label = labelOf(finding.title) || '建议项'
      suggestionLabels.push(label)
    }
  }

  for (const group of fpGroups.values()) {
    lines.push(`- 「${group.label}」${group.count} 条：${group.reason}`)
  }

  if (suggestionLabels.length > 0) {
    const shown = suggestionLabels.slice(0, 6).map((label) => `「${label}」`).join('、')
    const more = suggestionLabels.length > 6 ? ` 等 ${suggestionLabels.length} 条` : ''
    lines.push(
      `- ${shown}${more}：都是「建议加装」类的检查项，不加也能正常跑，属于锦上添花，**不用你现在处理**。`
    )
  }

  return lines.join('\n')
}

/** 渲染需要用户行动的两段。 */
function renderActionSections(mustDecide, discuss, askHuman = true, matcher = null) {
  const blocks = []
  let index = 0

  // 这里的条数就是架构汇报「需要你拍板」用的那个数：两边都来自
  // classifyFindings 的 mustDecide，谁要改判据只能改那一处，不能各写一套。
  // auto 下不能写「需要你拍板」：报告没有确认按钮，这句话只会在 AI 的上下文里
  // 变成「有人欠我一批决定」，于是它去问人。改说「我按判定要处理的」。
  const heading = askHuman ? '需要你拍板的' : '我按判定要处理的'
  blocks.push(`## ${heading}（${mustDecide.length} 条）`)
  blocks.push('')
  if (mustDecide.length === 0) {
    blocks.push(askHuman ? '这次没有需要你拍板的事。' : '这次没有需要你决定的事。')
    blocks.push('')
  } else {
    for (const finding of mustDecide) {
      index += 1
      blocks.push(renderFindingBlock(finding, index, matcher))
      blocks.push('')
    }
  }

  blocks.push(`## 可以商量着办的（${discuss.length} 条）`)
  blocks.push('')
  if (discuss.length === 0) {
    blocks.push('这次没有需要商量的事。')
    blocks.push('')
  } else {
    for (const finding of discuss) {
      index += 1
      blocks.push(renderFindingBlock(finding, index, matcher))
      blocks.push('')
    }
  }

  return blocks.join('\n').replace(/\n+$/, '')
}

/** 渲染「如果只做一件事」。 */
function renderOneThing(mustDecide, discuss) {
  const first = mustDecide[0] || discuss[0]
  if (!first) return '## 如果只做一件事\n\n这次没有必须动手的事，保持现状即可。'

  const playbook = playbookOf(first)
  const title = humanTitleOf(first)
  const options = Array.isArray(playbook.options) && playbook.options.length
    ? playbook.options
    : DEFAULT_PLAYBOOK.options
  const recommended = options.find((option) => option.recommended) || options[0]
  const sentence = recommended
    ? `先把「${title}」处理掉：${recommended.label}。`
    : `先把「${title}」处理掉。`
  return `## 如果只做一件事\n\n${sentence}`
}

/**
 * 把 findings 渲染成给非技术同学看的 Markdown 报告。
 *
 * @param {Array<Record<string, unknown>>} findings
 * @param {{ scannedFiles?: number, totalFiles?: number, scanTime?: string, fpStoreError?: string }} [meta]
 * @param {boolean} [askHuman]
 * @param {FpMatcher | null} [matcher] 项目误报登记表（不传则只用发布物种子）
 * @returns {string} Markdown 字符串
 */
export function renderTechReport(findings, meta = {}, askHuman = true, matcher = null) {
  const { mustDecide, discuss, ignore } = classifyFindings(findings, matcher)
  // 标题段的每个数字都从同一份计数取：不用管 + 要关注 = 发现总数，
  // 并且把「不用管」拆成误报 / 建议，读者自己相加也能对上。
  const tally = tallyOf(mustDecide, discuss, ignore, matcher)
  const metaObj = meta && typeof meta === 'object' ? meta : {}

  const scanned = Number.isFinite(metaObj.scannedFiles)
    ? metaObj.scannedFiles
    : Number.isFinite(metaObj.totalFiles)
      ? metaObj.totalFiles
      : null

  const head = ['# 技术汇报（给不懂代码的人看）', '']
  const scope = scanned === null
    ? `这次检查完成，发现 ${tally.total} 条。`
    : `这次检查了 ${scanned} 个文件，发现 ${tally.total} 条。`
  head.push(`> ${scope}**其中 ${tally.ignore} 条不用你管**${ignoreBreakdown(tally)}，`)
  head.push(askHuman
    ? `> 真正需要你关注的是 ${tally.attention} 条。`
    // auto：不向人要决定。说「我按判定处理」，并说明依据留在哪。
    : `> 其中 ${tally.attention} 条我按判定处理（依据逐条写在下面）。`)
  // 读不回来就明说，不让它看起来像「本项目没有误报登记」。
  if (asText(metaObj.fpStoreError).length > 0) {
    head.push(`> 误报登记读不回来（${asText(metaObj.fpStoreError)}），本次没有应用任何误报过滤。`)
  }
  const expiredTotal = asMatcher(matcher)?.expired?.length ?? 0
  if (expiredTotal > 0) {
    head.push(`> ${expiredTotal} 条误报登记已过期，等你复核（过期条目只标注、不过滤）。`)
  }

  const parts = [
    head.join('\n'),
    renderIgnoreSection(ignore, matcher),
    renderActionSections(mustDecide, discuss, askHuman, matcher),
    renderOneThing(mustDecide, discuss),
  ]

  return `${parts.join('\n\n')}\n`
}

/**
 * 单条发现的人话标题。
 *
 * 供侧栏下钻等「只显示一行标题」的场合使用：有剧本的规则取剧本标题
 * （「命令注入」→ 更有信息量的说法），没有的至少去掉 [RULE-ID] 前缀，
 * 不让非技术人员面对一串编号。
 *
 * @param {unknown} finding
 * @returns {string}
 */
export function plainTitle(finding) {
  const raw = asText(/** @type {any} */ (finding)?.title ?? /** @type {any} */ (finding)?.detail)
  if (raw.length === 0) return ''
  const ruleId = ruleIdOfTitle(raw)
  if (ruleId !== '' && Object.prototype.hasOwnProperty.call(RULE_PLAYBOOK, ruleId)) {
    const title = asText(RULE_PLAYBOOK[ruleId]?.title)
    if (title.length > 0) return title
  }
  return raw.replace(/^\s*\[[A-Za-z0-9][A-Za-z0-9-]*\]\s*/, '').replace(/\s*-\s*(warn|fail)\s*$/i, '').trim()
}
