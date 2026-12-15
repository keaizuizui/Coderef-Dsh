/**
 * 常驻审计的「一句话结论」（纯函数）。
 *
 * 只做一件事：把 report-probe.status() 那份结构化数据翻译成一句中文，
 * 回答不懂代码的人真正关心的问题——「项目现在有什么值得我管」。
 * 它不产出绑定动作、不算分数、不下钻明细，那些归别处。
 *
 * 不读盘、不调内核、不 import node:fs、不做同步 IO；输入全由参数传入，
 * 任何畸形输入都只返回字符串，不抛错。
 *
 * 口径复用：status.top 已由 report-probe 经 tech-plain 的 classifyFindings 降噪，
 * 这里不另起一套降噪规则；本模块只外露类别（高危/中危/低危）与件数，
 * 标题与文件名一律不进注入，要具体哪一件请回工具取当次结果。
 *
 * 不说谎的边界：
 *   - 没数据就说「还没跑过审计 / 读不出来」，绝不说「无问题」；
 *   - 数字只来自参数，没给就不写，输出里不出现 null / NaN / undefined；
 *   - 降噪后为空就说「都是误报或建议项」，不把已核实的误报重新包装成风险；
 *   - 过期只说事实（数据时间 / 已过期），不把它当现状引用。
 *
 * 输出上限 60 字，与 four-states.js 的 MAX_DETAIL 一致；
 * 超长时先截正文，保留句尾的过期标记（事实不能被截掉）。
 */

/** 与 four-states.js 的 MAX_DETAIL 保持一致。 */
const MAX_LEN = 60
/** 截断时至少留给正文的字数，避免只剩一句过期标记。 */
const MIN_BODY = 8

/** @param {unknown} value @returns {string} 去空白字符串，否则空串 */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** 只接受参数里真实给出的非负数字，其余一律 null（不臆造 0）。 */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

/** @param {unknown} value @returns {boolean} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {number} value @returns {string} 两位补零 */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/** 从 scan_ts 里取「MM-DD HH:mm」，取不到返回空串（不猜时间）。 */
function stampOf(scanTs) {
  const text = asText(scanTs)
  const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})/)
  if (!match) return ''
  return `${pad2(Number(match[2]))}-${pad2(Number(match[3]))} ${pad2(Number(match[4]))}:${match[5]}`
}

/** 过期 / 时间存疑的句尾标记；新鲜或没有时间就不加。 */
function staleSuffix(status) {
  const obj = isObject(status) ? status : {}
  if (obj.fresh === false) {
    const stamp = stampOf(obj.scanTs)
    return stamp ? `（数据 ${stamp}，已过期）` : '（数据已过期）'
  }
  // 有扫描时间却判断不了新鲜度：如实标存疑，不冒充新鲜。
  if (obj.fresh === null && asText(obj.scanTs)) {
    const stamp = stampOf(obj.scanTs)
    return stamp ? `（数据 ${stamp}，时效存疑）` : '（数据时效存疑）'
  }
  return ''
}

/** 没数据时说什么：区分「没跑过」「读不出来」「跑得不完整」，都不用「无法判断」搪塞。 */
function noDataLine(status) {
  const reason = asText(isObject(status) ? status.reason : '')
  if (/不可读|读取失败/.test(reason)) return '检查结果读不出来，可能文件坏了。要我重跑一次吗？'
  if (/发现列表|文件数|声称|缺少|不可信/.test(reason)) return '这次没查完整，结果不可信。要我重跑一遍吗？'
  return '这项目还没检查过。要我查一遍吗？'
}

/** 严重级别外露的只有三档，其余（含缺失）不外露——不替内核补一个类别。 */
const SEVERITY_ORDER = ['高危', '中危', '低危']

/** @param {unknown} item @returns {string} 高危 / 中危 / 低危 / 空串 */
function categoryOf(item) {
  const severity = asText(item?.severity).toLowerCase()
  if (severity === 'critical' || severity === 'high') return '高危'
  if (severity === 'medium') return '中危'
  if (severity === 'low') return '低危'
  return ''
}

/**
 * 只留类别：标题（具体是什么问题）与文件名（在哪儿）都不进注入。
 *
 * 这是被真实回合逼出来的收缩：注入里带标题时，模型直接复述「主要在硬编码密码、
 * 命令注入」当结论，一次工具都没调——因为看起来证据已经给了。留下类别与件数，
 * 模型知道「有事、几件、多严重」，但要知道是哪一件、在哪个文件，只能回工具取。
 *
 * @param {Array<Record<string, any>>} top
 * @returns {string} 单一类别原样返回；多类别加括号；都没有返回空串
 */
function categoryText(top) {
  const seen = new Set()
  for (const item of top) {
    const category = categoryOf(item)
    if (category) seen.add(category)
  }
  const categories = SEVERITY_ORDER.filter(category => seen.has(category))
  if (categories.length === 0) return ''
  if (categories.length === 1) return categories[0]
  return `（${categories.join('、')}）`
}

/**
 * 需要人拿主意的那句话。
 *
 * 对「听不懂的人」说话的要点：先说他该做什么，再给类别与件数。
 * 不写「N 条要你拍板」——「拍板」是内部行话，「件」才是人话。
 *
 * @param {Array<Record<string, any>>} top 最要紧的几条（只取类别与件数）
 * @param {boolean} [askHuman] confirm 策略：false（auto）时不问人
 */
function decideLine(top, askHuman = true) {
  const count = top.length
  const category = categoryText(top)
  if (!askHuman) {
    // auto：这些是「我按判定处理的东西」，不是「等你决定的单子」。
    // 原来这里照样说「等你拿主意…想看吗？」——注入和报告都在等一个人来点，
    // 而人根本没打算点，AI 于是被推着去问。这是「什么都不知道就问问问」的一半成因。
    if (count === 1) {
      return category ? `我按判定处理 1 件${category}` : '我按判定处理 1 件，明细在报告里'
    }
    // 数量词整体拼接，动词紧贴数量词，数字与量词之间留一个空格。
    //
    // 踩过两次排版：写成 `处理 ${many}` 得到「处理 至少 3 件」（动词后多空格），
    // 写成 `处理${count} 件` 又得到「处理2 件」（数字前少空格）。
    // 中文只在这三处留空格：数字与量词之间、中文与英文之间、中文与数字之间
    // （「共 20 条」）。所以「处理」+「至少3件」要直接连，
    // 并把数字写成 `至少 3 件` / `2 件` 这种带空格的形态。
    if (count >= 3) return `我按判定处理至少 3 件${category}`
    return `我按判定处理 ${count} 件${category}`
  }
  if (count === 1) {
    return category ? `有 1 件${category}等你拿主意。要我细说吗？` : '有 1 件等你拿主意，展开能看到在哪'
  }
  const head = count >= 3 ? '至少 3 件' : `${count} 件`
  return `${head}${category}等你拿主意。想看吗？`
}

/**
 * 有数据但没有需要人拿主意的那句话。
 *
 * 这里最容易犯两个错：一是把「高危 4 / 中危 15 / 低危 1」三档数字堆在一起，
 * 二是不说「所以跟你有什么关系」。改法：一句话给出结论（要不要动手），再给一个选择。
 */
function quietLine(status, high, medium, low, askHuman) {
  if (high !== null && high > 0) {
    // 有「高危」但都核实为误报：用户真正关心的是「我还用不用管」
    if (medium !== null && medium > 0) {
      // auto 下不能问「想看那 N 件吗？」——那是在向人索要一个决定，
      // 而 auto 的全部意思就是「不用人决定」。想看的入口在报告页，不必在这里问。
      return askHuman
        ? `${high} 件查下来是误报，另 ${medium} 件不急。想看那 ${medium} 件吗？`
        : `${high} 件查下来是误报，另 ${medium} 件不急（明细在报告里）`
    }
    return `${high} 件查下来都是误报，不用管`
  }
  if (medium !== null && medium > 0) {
    return askHuman
      ? `${medium} 个地方能改进，都不急。想看最值得动的几个吗？`
      : `${medium} 个地方能改进，都不急（明细在报告里）`
  }
  if (low !== null && low > 0) {
    return `${low} 个都是小建议，不用管`
  }
  if (high === null && medium === null && low === null) {
    return '结果数据不全，看不出要不要动手'
  }
  const totalFiles = countOf(status.totalFiles)
  if (totalFiles !== null) return `看了 ${totalFiles} 个文件，没发现要动手的`
  return '这次没发现要动手的'
}

/** 字数上限：超长只截正文，句尾事实（过期标记）整段保留。 */
function fit(body, suffix) {
  const room = MAX_LEN - Array.from(suffix).length
  const limit = Math.max(MIN_BODY, room)
  const chars = Array.from(body)
  const trimmed = chars.length <= limit ? body : `${chars.slice(0, limit - 1).join('')}…`
  return `${trimmed}${suffix}`
}

/**
 * 把 report-probe 的 status() 翻译成一句人话结论。
 *
 * @param {{
 *   available?: boolean,
 *   totalFiles?: number | null,
 *   high?: number | null,
 *   medium?: number | null,
 *   low?: number | null,
 *   top?: Array<{ title?: string, file?: string, severity?: string }>,
 *   scanTs?: string,
 *   fresh?: boolean | null,
 *   reason?: string,
 * } | null | undefined} status report-probe.status() 的形状（允许更少字段）
 * @param {boolean} [askHuman] confirm 策略：false（auto）时措辞改成「我按判定处理」
 * @returns {string} 不超过 60 字的中文结论
 */
export function auditConclusion(status, askHuman = true) {
  const obj = isObject(status) ? status : {}

  if (obj.available !== true) {
    return fit(noDataLine(obj), '')
  }

  const high = countOf(obj.high)
  const medium = countOf(obj.medium)
  const low = countOf(obj.low)
  const top = Array.isArray(obj.top) ? obj.top.filter(isObject) : []

  const body = top.length > 0 ? decideLine(top, askHuman) : quietLine(obj, high, medium, low, askHuman)
  return fit(body, staleSuffix(obj))
}
