/**
 * 判据即数据：参数形态类判断的求值器（weakreferee 的规则包思路，重写实现）。
 *
 * 为什么单独一层：`change.js` 里那 6 条判断需要「改前 vs 改后」两份内容，硬套
 * JSON 会失真；而「必填键缺了没有、键名是不是拼错、路径越界、空命令」这类
 * 参数形态判断，只有一份输入，天然是数据。加一条只改 `rules/*.json`，不改 JS。
 *
 * 三条语义约定（照抄的是语义，不是实现）：
 *   1. **字段没给 ≠ 值不对**：`regexMiss` 在字段不存在时返回 false，不是 true。
 *   2. **引号里的内容不算命令**：判 shell 参数前先抹掉引号内字面量，否则「一句话
 *      里提到这个词」就被误判（`stripQuoted`）。
 *   3. **装载期校验正则**：编译失败、超长、疑似灾难性回溯直接拒装，并说明原因，
 *      不让一个坏判据把判定器卡死。
 *
 * 还补一条本仓的硬约束：**判不了就跳过，不算通过**。需要历史的判据在没有历史
 * （宿主不提供工具结果事件）时返回 `skipped`，由调用方如实记账，绝不静默放行成
 * 「检查通过」。
 *
 * 只用 `node:` 内置（L0-0005）。
 */
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { deny, sessionKey } from './deny.js'

/** 判据动作只有两档：拦下 / 提醒（提醒记账但不拦）。 */
export const ACTIONS = Object.freeze(['block', 'warn'])

/** 单条正则的长度上限：超过它多半是把整段文件塞进了判据。 */
const MAX_PATTERN_LENGTH = 300

/** 疑似灾难性回溯：嵌套量词或开口大重复。装载期拒绝，运行期就不可能卡死。 */
const REDOS_HINTS = [
  /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/u,
  /\{[0-9]{4,},?\}/u,
]

/** 判据包所在目录（随插件发布的 `src/guards/rules/`）。 */
export const RULE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'rules')

/**
 * 校验一条正则能否安全装载。
 * @param {string} pattern
 * @param {string} [flags]
 * @returns {{ ok: true, re: RegExp } | { ok: false, reason: string }}
 */
export function validatePattern(pattern, flags = '') {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, reason: 'pattern 必须是非空字符串' }
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { ok: false, reason: `pattern 超过 ${MAX_PATTERN_LENGTH} 字符（疑似把整段内容写进判据）` }
  }
  for (const hint of REDOS_HINTS) {
    if (hint.test(pattern)) return { ok: false, reason: 'pattern 疑似灾难性回溯（嵌套量词/超大重复），拒绝装载' }
  }
  let re
  try {
    re = new RegExp(pattern, flags)
  } catch (error) {
    return { ok: false, reason: `pattern 编译失败：${String(error?.message ?? error)}` }
  }
  return { ok: true, re }
}

/**
 * 抹掉引号内的字面量：判「命令里有没有某个动词」时，引号里提到的不算。
 * 单引号 / 双引号都抹，保留引号本身，避免把两个参数粘成一个。
 * @param {string} text
 * @returns {string}
 */
export function stripQuoted(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/"(?:[^"\\]|\\.)*"/gu, '""')
    .replace(/'(?:[^'\\]|\\.)*'/gu, "''")
}

/**
 * 读取 `arguments.a.b` 形式的路径。
 * @param {Record<string, any>} source
 * @param {string} path
 * @returns {{ present: boolean, value: any }}
 */
function readPath(source, path) {
  const parts = String(path).split('.')
  if (parts[0] !== 'arguments') return { present: false, value: undefined }
  let cursor = source?.args
  for (const part of parts.slice(1)) {
    if (cursor === null || typeof cursor !== 'object') return { present: false, value: undefined }
    if (!Object.prototype.hasOwnProperty.call(cursor, part)) return { present: false, value: undefined }
    cursor = cursor[part]
  }
  return { present: true, value: cursor }
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isBlank(value) {
  return typeof value === 'string' && value.trim().length === 0
}

/**
 * 稳定序列化：键排序，函数/undefined 落成固定标记，保证同一调用同一指纹。
 * @param {any} value
 * @returns {string}
 */
function stableStringify(value) {
  const seen = new WeakSet()
  const walk = input => {
    if (input === null || typeof input !== 'object') {
      return typeof input === 'function' ? '"<fn>"' : JSON.stringify(input) ?? 'null'
    }
    if (seen.has(input)) return '"<cycle>"'
    seen.add(input)
    if (Array.isArray(input)) return `[${input.map(walk).join(',')}]`
    return `{${Object.keys(input).sort().map(key => `${JSON.stringify(key)}:${walk(input[key])}`).join(',')}}`
  }
  try {
    return walk(value)
  } catch {
    return String(value)
  }
}

/**
 * 一次调用的指纹：工具名 + 参数。跨调用判据只认它，不读模型自述。
 * @param {string} tool
 * @param {any} args
 * @returns {string}
 */
export function callFingerprint(tool, args) {
  return createHash('sha1').update(`${tool}\u0000${stableStringify(args)}`, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 校验一个条件节点。
 * @param {any} condition
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateCondition(condition) {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) {
    return { ok: false, reason: 'condition 必须是对象' }
  }
  const keys = Object.keys(condition)
  if (keys.length === 1 && (keys[0] === 'any' || keys[0] === 'all')) {
    const list = condition[keys[0]]
    if (!Array.isArray(list) || list.length === 0) return { ok: false, reason: `${keys[0]} 必须是非空数组` }
    for (const child of list) {
      const checked = validateCondition(child)
      if (!checked.ok) return checked
    }
    return { ok: true }
  }
  if (keys.length === 1 && keys[0] === 'not') {
    return validateCondition(condition.not)
  }
  if (typeof condition.type !== 'string' || !LEAF_TYPES.has(condition.type)) {
    return { ok: false, reason: `未知条件类型：${JSON.stringify(condition.type)}` }
  }
  // 看参数的条件需要 in；看历史的（argRepeat / failRepeat / callCountSince）不需要。
  const needsPaths = PATH_TYPES.has(condition.type)
  if (needsPaths) {
    if (!Array.isArray(condition.in) || condition.in.length === 0) {
      return { ok: false, reason: `${condition.type} 需要非空 in 数组` }
    }
    for (const path of condition.in) {
      if (typeof path !== 'string' || !path.startsWith('arguments.')) {
        return { ok: false, reason: `in 里的路径必须以 arguments. 开头：${JSON.stringify(path)}` }
      }
    }
  }
  if (condition.type === 'regexHit' || condition.type === 'regexMiss') {
    const checked = validatePattern(condition.pattern, condition.flags ?? '')
    if (!checked.ok) return checked
  }
  if (condition.type === 'argRepeat' || condition.type === 'failRepeat' || condition.type === 'callCountSince') {
    if (!Number.isInteger(condition.min) || condition.min < 1) {
      return { ok: false, reason: `${condition.type} 需要整数 min ≥ 1` }
    }
  }
  if (condition.type === 'callCountSince') {
    if (!Number.isInteger(condition.windowMs) || condition.windowMs < 1) {
      return { ok: false, reason: 'callCountSince 需要整数 windowMs ≥ 1' }
    }
  }
  return { ok: true }
}

/** 叶子条件类型；新增一种必须同时改 schema.json 与本集合。 */
export const CONDITION_TYPES = Object.freeze([
  'missingAll',
  'emptyString',
  'regexHit',
  'regexMiss',
  'pathOutside',
  'argRepeat',
  'failRepeat',
  'callCountSince',
])

const LEAF_TYPES = new Set(CONDITION_TYPES)

/** 需要 `in`（参数路径）的条件类型；其余看调用历史。 */
const PATH_TYPES = new Set(['missingAll', 'emptyString', 'regexHit', 'regexMiss', 'pathOutside'])

/**
 * 校验一条判据。
 * @param {any} rule
 * @returns {{ ok: true, rule: any } | { ok: false, reason: string }}
 */
export function validateRule(rule) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) return { ok: false, reason: '判据必须是对象' }
  const id = typeof rule.id === 'string' ? rule.id : ''
  if (!/^[A-Z][A-Z0-9-]{2,48}$/u.test(id)) return { ok: false, reason: `判据 id 不合法：${JSON.stringify(rule.id)}` }
  for (const key of ['title', 'message', 'fix']) {
    if (typeof rule[key] !== 'string' || rule[key].trim().length === 0) {
      return { ok: false, reason: `${id}: ${key} 必须是非空字符串` }
    }
  }
  if (rule.when !== 'tool:pre') return { ok: false, reason: `${id}: when 只支持 tool:pre` }
  const tool = rule.appliesTo?.tool
  const toolsOk = tool === '*' || (typeof tool === 'string' && tool.length > 0)
    || (Array.isArray(tool) && tool.length > 0 && tool.every(item => typeof item === 'string' && item.length > 0))
  if (!toolsOk) return { ok: false, reason: `${id}: appliesTo.tool 必须是 '*'、工具名或非空工具名数组` }
  if (!ACTIONS.includes(rule.action)) return { ok: false, reason: `${id}: action 只能是 block / warn` }
  if (!['A', 'B', 'C'].includes(rule.severity)) return { ok: false, reason: `${id}: severity 只能是 A/B/C` }
  if (!['contract', 'policy'].includes(rule.scope)) return { ok: false, reason: `${id}: scope 只能是 contract / policy` }
  if (rule.testedOn !== undefined && (!Array.isArray(rule.testedOn)
    || rule.testedOn.some(item => typeof item !== 'string' || item.length === 0))) {
    return { ok: false, reason: `${id}: testedOn 必须是字符串数组（出处登记）` }
  }
  const condition = validateCondition(rule.condition)
  if (!condition.ok) return { ok: false, reason: `${id}: ${condition.reason}` }
  return { ok: true, rule }
}

/**
 * 校验整包：坏判据被拒绝并给出原因，好判据继续装载（一条坏判据不该让整包失效）。
 * @param {any} pack
 * @returns {{ ok: boolean, version: number, rules: any[], rejected: Array<{ id: string, reason: string }> }}
 */
export function validateRulePack(pack) {
  if (pack === null || typeof pack !== 'object' || !Array.isArray(pack.rules)) {
    return { ok: false, version: 0, rules: [], rejected: [{ id: '', reason: '判据包必须是 {version, rules[]}' }] }
  }
  /** @type {Array<{ id: string, reason: string }>} */
  const rejected = []
  /** @type {any[]} */
  const rules = []
  const seen = new Set()
  for (const rule of pack.rules) {
    const checked = validateRule(rule)
    if (!checked.ok) {
      rejected.push({ id: String(rule?.id ?? ''), reason: checked.reason })
      continue
    }
    if (seen.has(checked.rule.id)) {
      rejected.push({ id: checked.rule.id, reason: '判据 id 重复' })
      continue
    }
    seen.add(checked.rule.id)
    rules.push(checked.rule)
  }
  return {
    ok: rejected.length === 0,
    version: Number.isInteger(pack.version) ? pack.version : 0,
    rules,
    rejected,
  }
}

/**
 * 读并校验判据包。文件缺失或坏包都返回空规则集 + 原因，绝不抛（一个坏文件
 * 不能让整个插件启动失败）。
 * @param {string} [dir]
 * @returns {{ version: number, rules: any[], rejected: Array<{ id: string, reason: string }>, error?: string }}
 */
export function loadRulePack(dir = RULE_DIR) {
  const file = join(dir, 'param-rules.json')
  let pack
  try {
    pack = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return { version: 0, rules: [], rejected: [], error: `判据包读取失败 ${file}：${String(error?.message ?? error)}` }
  }
  const checked = validateRulePack(pack)
  return { version: checked.version, rules: checked.rules, rejected: checked.rejected }
}

/**
 * 工具名是否被这条判据覆盖。
 * @param {any} rule
 * @param {string} tool
 * @returns {boolean}
 */
function appliesTo(rule, tool) {
  const target = rule.appliesTo?.tool
  if (target === '*') return true
  if (Array.isArray(target)) return target.includes(tool)
  return target === tool
}

/**
 * 求值一个条件节点。
 *
 * @param {any} condition
 * @param {{ tool: string, args: any, fingerprint: string, history?: any, session: string, root?: string }} call
 * @returns {{ matched: boolean, skipped?: boolean, reason?: string, hit?: string }}
 */
export function evaluateCondition(condition, call) {
  if (condition === null || typeof condition !== 'object') return { matched: false }

  if (Array.isArray(condition.any)) {
    let skipped = null
    for (const child of condition.any) {
      const result = evaluateCondition(child, call)
      if (result.matched) return result
      if (result.skipped === true && skipped === null) skipped = result
    }
    return skipped ?? { matched: false }
  }
  if (Array.isArray(condition.all)) {
    let skipped = null
    for (const child of condition.all) {
      const result = evaluateCondition(child, call)
      if (!result.matched) {
        if (result.skipped === true) skipped = result
        else return { matched: false, reason: result.reason }
      }
    }
    return skipped ?? { matched: true }
  }
  if (condition.not !== undefined) {
    const inner = evaluateCondition(condition.not, call)
    if (inner.skipped === true) return inner
    return { matched: !inner.matched, reason: inner.reason }
  }

  const paths = Array.isArray(condition.in) ? condition.in : []
  const values = paths.map(path => readPath(call, path))
  /** 有值（present）的字符串值列表 */
  const strings = values.filter(entry => entry.present && typeof entry.value === 'string').map(entry => entry.value)

  switch (condition.type) {
    case 'missingAll':
      // 字段没给才算「缺」；给了空串是「值不对」，归 emptyString 管。
      return { matched: values.every(entry => !entry.present) }

    case 'emptyString':
      return { matched: strings.some(value => value.trim().length === 0) }

    case 'regexHit': {
      const re = validatePattern(condition.pattern, condition.flags ?? '')
      if (!re.ok) return { matched: false, skipped: true, reason: re.reason }
      for (const value of strings) {
        // 约定 2：判命令形态前抹掉引号内字面量。
        const subject = condition.stripQuoted === true ? stripQuoted(value) : value
        if (re.re.test(subject)) return { matched: true, hit: subject.slice(0, 120) }
      }
      return { matched: false }
    }

    case 'regexMiss': {
      // 约定 1：字段没给时返回 false——「没说」不是「说错了」。
      if (strings.length === 0) return { matched: false }
      const re = validatePattern(condition.pattern, condition.flags ?? '')
      if (!re.ok) return { matched: false, skipped: true, reason: re.reason }
      for (const value of strings) {
        const subject = condition.stripQuoted === true ? stripQuoted(value) : value
        if (re.re.test(subject)) return { matched: false, hit: subject.slice(0, 120) }
      }
      return { matched: true }
    }

    case 'pathOutside': {
      const root = call.root
      if (typeof root !== 'string' || root.length === 0) {
        return { matched: false, skipped: true, reason: '没有项目根，无法判断路径越界' }
      }
      for (const value of strings) {
        const abs = isAbsolute(value) ? normalize(value) : resolve(root, value)
        const rel = relative(root, abs)
        const outside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
        if (outside) return { matched: true, hit: value }
      }
      return { matched: false }
    }

    case 'argRepeat': {
      if (call.history === undefined || call.history === null) {
        return { matched: false, skipped: true, reason: '没有调用历史：无法判断是否重复' }
      }
      const windowMs = Number(condition.windowMs ?? 600_000)
      const count = call.history.count({
        session: call.session,
        fingerprint: call.fingerprint,
        windowMs,
      })
      return count >= Number(condition.min) ? { matched: true, hit: `同参数前 ${count} 次` } : { matched: false }
    }

    case 'failRepeat': {
      if (call.history === undefined || call.history === null) {
        return { matched: false, skipped: true, reason: '没有调用历史：无法判断失败后是否重发' }
      }
      const lastFailed = call.history.lastFailed({
        session: call.session,
        fingerprint: call.fingerprint,
      })
      if (lastFailed === null) {
        // 宿主不提供工具结果事件时 lastFailed 未知（null）——如实跳过。
        return { matched: false, skipped: true, reason: '宿主未提供工具结果事件：无法判断上一次是否失败' }
      }
      return { matched: lastFailed === true }
    }

    case 'callCountSince': {
      if (call.history === undefined || call.history === null) {
        return { matched: false, skipped: true, reason: '没有调用历史：无法判断窗口内调用次数' }
      }
      const count = call.history.count({
        session: call.session,
        fingerprint: call.fingerprint,
        windowMs: Number(condition.windowMs),
      })
      return count >= Number(condition.min) ? { matched: true, hit: `窗口内前 ${count} 次` } : { matched: false }
    }

    default:
      return { matched: false, skipped: true, reason: `未知条件类型 ${String(condition.type)}` }
  }
}

/**
 * 对一次调用求值整包。
 *
 * @param {any[]} rules
 * @param {{ tool: string, args: any, root?: string }} call
 * @param {{ history?: any, session?: string }} [options]
 * @returns {{
 *   block: { ruleId: string, rule: any, hit?: string } | null,
 *   warns: Array<{ ruleId: string, rule: any, hit?: string }>,
 *   skipped: Array<{ ruleId: string, reason: string }>,
 *   checked: number,
 * }}
 */
export function evaluateRules(rules, call, options = {}) {
  const tool = String(call?.tool ?? '')
  const args = call?.args
  const session = String(options.session ?? 'global')
  const context = {
    tool,
    args,
    root: call?.root,
    session,
    history: options.history,
    fingerprint: callFingerprint(tool, args),
  }
  /** @type {{ ruleId: string, rule: any, hit?: string } | null} */
  let block = null
  /** @type {Array<{ ruleId: string, rule: any, hit?: string }>} */
  const warns = []
  /** @type {Array<{ ruleId: string, reason: string }>} */
  const skipped = []
  let checked = 0

  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!appliesTo(rule, tool)) continue
    checked += 1
    const result = evaluateCondition(rule.condition, context)
    if (result.skipped === true && result.matched !== true) {
      skipped.push({ ruleId: rule.id, reason: String(result.reason ?? '判不了') })
      continue
    }
    if (result.matched !== true) continue
    if (rule.action === 'block') {
      if (block === null) block = { ruleId: rule.id, rule, hit: result.hit }
      continue
    }
    warns.push({ ruleId: rule.id, rule, hit: result.hit })
  }

  return { block, warns, skipped, checked }
}

/**
 * 会话内的调用历史，跨调用判据的唯一数据源。
 *
 * 只记「工具名 + 参数指纹 + 时间」，不记参数内容。宿主若将来提供工具结果
 * 事件，调用方用 `markResult` 补上成败；在那之前 `lastFailed` 返回 null
 * （未知），对应判据如实跳过。
 *
 * @param {{ maxEntries?: number, now?: () => number }} [options]
 */
export function createCallHistory({ maxEntries = 500, now = () => Date.now() } = {}) {
  /** @type {Array<{ session: string, fingerprint: string, at: number, failed: boolean | null }>} */
  const entries = []
  const lastFailure = new Map()

  const keyOf = (session, fingerprint) => `${session}\u0000${fingerprint}`

  return {
    /**
     * @param {{ session?: string, fingerprint: string, failed?: boolean | null }} call
     */
    record({ session = 'global', fingerprint, failed = null }) {
      entries.push({ session: String(session), fingerprint: String(fingerprint), at: now(), failed })
      if (failed !== null && failed !== undefined) lastFailure.set(keyOf(session, fingerprint), failed === true)
      while (entries.length > maxEntries) entries.shift()
    },

    /**
     * 宿主有结果事件时用：给最近一次同指纹调用补成败。
     * @param {{ session?: string, fingerprint: string, failed: boolean }} result
     */
    markResult({ session = 'global', fingerprint, failed }) {
      lastFailure.set(keyOf(session, fingerprint), failed === true)
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (entries[index].session !== session || entries[index].fingerprint !== fingerprint) continue
        entries[index].failed = failed === true
        return
      }
    },

    /**
     * 窗口内、同一会话、同一指纹的历史调用次数（不含本次）。
     * @param {{ session?: string, fingerprint: string, windowMs: number }} query
     * @returns {number}
     */
    count({ session = 'global', fingerprint, windowMs }) {
      const from = now() - windowMs
      let total = 0
      for (const entry of entries) {
        if (entry.session !== session || entry.fingerprint !== fingerprint) continue
        if (entry.at < from) continue
        total += 1
      }
      return total
    },

    /**
     * 最近一次同指纹调用是否失败；未知返回 null（不是 false）。
     * @param {{ session?: string, fingerprint: string }} query
     * @returns {boolean | null}
     */
    lastFailed({ session = 'global', fingerprint }) {
      const key = keyOf(session, fingerprint)
      return lastFailure.has(key) ? lastFailure.get(key) : null
    },

    /** @returns {number} */
    size() {
      return entries.length
    },

    clear() {
      entries.length = 0
      lastFailure.clear()
    },
  }
}

/**
 * 数据判据守卫：block 走既有拒绝语义，warn 只记账（不拦）。
 *
 * 「warn 不是放行」：它把这次命中写进规则账本，下一轮由人看账本决定转正或退役。
 * 这与 `guards/deny.js` 的「guard 没有 allow 结果」不冲突——warn 不返回任何值，
 * 拒绝权仍然只属于 block。
 *
 * @param {object} options
 * @param {{ rules?: any[], rejected?: any[] }} options.pack
 * @param {any} [options.trace]
 * @param {{ record?: Function } | null} [options.ledger]
 * @param {any} [options.history]
 * @param {() => string} [options.projectRoot]
 * @returns {(exec: any) => string | undefined}
 */
export function createParamRuleGuard({ pack, trace, ledger = null, history = null, projectRoot }) {
  const rules = Array.isArray(pack?.rules) ? pack.rules : []
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot

  return function paramRuleGuard(exec) {
    if (rules.length === 0) return undefined
    const tool = String(exec?.name ?? '')
    if (tool.length === 0) return undefined
    const session = sessionKey(exec)
    const args = exec?.arguments

    const outcome = evaluateRules(rules, { tool, args, root: root() }, { history, session })

    for (const skipped of outcome.skipped) {
      ledger?.record?.({
        ruleId: skipped.ruleId,
        action: 'skip',
        tool,
        session,
        reason: skipped.reason,
      })
    }
    for (const warn of outcome.warns) {
      ledger?.record?.({
        ruleId: warn.ruleId,
        action: 'warn',
        tool,
        session,
        reason: warn.hit !== undefined ? `命中：${warn.hit}` : '命中',
      })
    }

    // 记一次尝试（不含结果）：跨调用判据的计数基础。放在判定之后，
    // 让本次调用不计入「之前重复了几次」。
    history?.record?.({
      session,
      fingerprint: callFingerprint(tool, args),
      failed: null,
    })

    if (outcome.block === null) return undefined
    const rule = outcome.block.rule
    return deny(trace, exec, rule.id, [
      `coderef-dsh 守卫拒绝：${rule.id}「${rule.title}」`,
      `  判定：${rule.message}`,
      outcome.block.hit !== undefined ? `  命中：${outcome.block.hit}` : '',
      `  出路：${rule.fix}`,
      '  说明：这条判定来自 data 判据包（src/guards/rules），改判据只改 JSON，不改 JS。',
    ])
  }
}
