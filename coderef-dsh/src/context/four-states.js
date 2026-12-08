/**
 * 四态常驻的纯渲染零件（Host 侧）。
 *
 * 只做一件事：把四态各自的状态对象翻译成四行人话。
 * 不判断、不美化、不调用内核、不写文件、不 import 任何东西。
 *
 * 诚实边界：
 * - 没数据就说「无法判断」，绝不说「无问题」；
 * - 没有结论就说「暂无可展示结论」，不造结论；
 * - 输入没给数字就不写数字；
 * - 被标记为过期的，行尾如实标注。
 */

export const STATE_KEYS = Object.freeze(['audit', 'report', 'governance', 'innovation'])

export const STATE_LABELS = Object.freeze({
  audit: '常驻审计',
  report: '人话报告',
  governance: '屎山治理',
  innovation: '创新传播',
})

// 用无原型对象查表，避免 status 传入 toString / constructor 之类的键。
const STATUS_WORDS = Object.freeze(Object.assign(Object.create(null), {
  ok: '正常',
  attention: '注意',
  unknown: '无法判断',
  not_applicable: '不适用',
}))

const EMPTY_SUMMARY = '暂无可展示结论'
const STALE_MARK = '（数据可能过期）'
const MAX_DETAIL = 60

/** @param {unknown} value @returns {string} 非空字符串，否则空串 */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** @param {string} text @returns {string} 不超过 60 字 */
function shorten(text) {
  const chars = Array.from(text)
  if (chars.length <= MAX_DETAIL) return text
  // 59 字 + 省略号，总长恰好 60。
  return chars.slice(0, MAX_DETAIL - 1).join('') + '…'
}

/**
 * @param {string} key
 * @param {unknown} raw
 * @returns {string} 单行人话
 */
function renderOne(key, raw) {
  const item = raw && typeof raw === 'object' ? raw : {}
  const word = STATUS_WORDS[item.status] || STATUS_WORDS.unknown
  const summary = asText(item.summary) || EMPTY_SUMMARY
  const detail = shorten(asText(item.detail))

  let line = `${STATE_LABELS[key]}｜${word}：${summary}`
  if (detail) line += `（${detail}）`
  if (item.fresh === false) line += STALE_MARK
  return line
}

/**
 * 把四态状态翻译成四行人话文本。
 *
 * @param {Record<string, {status?: string, summary?: string, detail?: string, fresh?: boolean}>} [states]
 * @returns {string} 四行文本，顺序 audit → report → governance → innovation
 */
export function renderFourStates(states = {}) {
  const source = states && typeof states === 'object' ? states : {}
  return STATE_KEYS.map((key) => renderOne(key, source[key])).join('\n')
}

/**
 * 把四态状态翻译成结构化条目（供侧栏面板分层展示使用）。
 *
 * 与 renderFourStates 完全同源：line 字段逐字等于 renderFourStates 里对应的那一行，
 * 所以「注入文本」和「面板文案」永远不会各说各话。
 * 只做翻译与投影，不新增任何数据：没给的字段就是空，绝不补默认值。
 *
 * @param {Record<string, {status?: string, summary?: string, detail?: string, fresh?: boolean}>} [states]
 * @returns {Array<{key: string, label: string, status: string, statusWord: string, summary: string, detail: string, fresh: boolean, line: string}>}
 */
export function toFourStateItems(states = {}) {
  const source = states && typeof states === 'object' ? states : {}
  return STATE_KEYS.map((key) => {
    const item = source[key] && typeof source[key] === 'object' ? source[key] : {}
    return {
      key,
      label: STATE_LABELS[key],
      status: STATUS_WORDS[item.status] ? item.status : 'unknown',
      statusWord: STATUS_WORDS[item.status] || STATUS_WORDS.unknown,
      summary: asText(item.summary) || EMPTY_SUMMARY,
      detail: shorten(asText(item.detail)),
      fresh: item.fresh !== false,
      line: renderOne(key, item),
    }
  })
}
