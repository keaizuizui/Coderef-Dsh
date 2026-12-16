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

/**
 * 常驻深检结论（`resident.status().last`）→ 审计态。
 *
 * 旧实现只看 `high > 0`：内核明确说"退化检测未执行"时 high=0，于是状态词
 * 显示「正常」，正文却是「深检未执行」——同一行自相矛盾，且是每轮注入里
 * 最容易被读成"没问题"的位置。
 *
 * 判定顺序（先否定，后肯定）：
 *   1. `深检失败` → attention（失败是要人管的）；
 *   2. 未执行 / 未确认 / degraded / executed=false → unknown（无法判断，
 *      绝不说「正常」）；
 *   3. 真正跑过且 high>0 → attention；
 *   4. 真正跑过且无 high → ok。
 *
 * 兼容旧形状：没有 executed/degraded 字段时按 verdict 判断，不补造结论。
 *
 * @param {any} state
 * @returns {{ status: 'ok'|'attention'|'unknown', summary: string } | null}
 */
export function auditStateFromResident(state) {
  if (state === null || typeof state !== 'object') return null
  const verdict = asText(state.verdict)
  const high = Number(state.high)
  const known = verdict.length > 0
    || typeof state.executed === 'boolean'
    || typeof state.degraded === 'boolean'
    || Number.isFinite(high)
  if (!known) return { status: 'unknown', summary: '' }

  const failed = /^深检失败/.test(verdict)
  const notRun = state.executed === false
    || state.degraded === true
    || /深检未执行|深检未确认|未执行/.test(verdict)

  let status = 'ok'
  if (failed) status = 'attention'
  else if (notRun) status = 'unknown'
  else if (Number.isFinite(high) && high > 0) status = 'attention'
  return { status, summary: verdict }
}
