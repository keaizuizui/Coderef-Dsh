/**
 * 规则本体 v0（6.7.5 / 借鉴 trustgraph-ai/trustgraph 的「本体是版本化数据 + 约束校验」）。
 *
 * 为什么要有：规则散在多处（`skills/coderef/references/rules.md`、`src/guards/rules/param-rules.json`、
 * `report/verify-hints.js`、`guards/change.js` 等），没有一处能回答
 * 「已登记的规则各自什么状态、本体与真源谁和谁对不上」。这里建一份**登记册（ontology registry）**：
 *   - 每条规则 = `id / kind / status / title / source / hintClass? / examples? / scanner?`；
 *   - `status`: `observed`（只进观察脚本，绝不进 findings/报告/指标）/ `active` / `deprecated`；
 *   - `validateRulesOntology()` 做纯函数确定性校验，并与现有真源**双向**交叉比对（`param-rules.json`
 *     的 id 与 title、`CHANGE-01..06`（`src/guards/change.js` 的 `CHANGE_RULE_IDS`）、`verify-hints`
 *     的检查类与 `ruleId → 检查类` 映射）——真源或本体任一边新增/改名/误加，校验就红（防漂移）。
 *
 * 覆盖面（如实）：已登记 param-rules 的 5 条守卫判据（PARAM/CROSS-*）、change.js 的 6 条变更守卫
 * （CHANGE-01..06）、verify-hints 的 5 个检查类（HINT-* 按检查类登记）与 1 条观察态（FALSY-01）；
 * 真正产出审计 findings 的 `AGENT-SEC-*` 与 `report/tech-plain.js` 的 `RULE_PLAYBOOK` **尚未登记**。
 *
 * 纪律：
 *   - 不改变任何运行时来源：`param-rules.json` 仍是守卫真源，`verify-hints.js` 仍是提示真源；
 *     本模块只做**登记册 + 校验**，不写盘、不读盘（交叉比对的数据由调用方传入）；
 *   - 不引 RDF/OWL/SHACL 依赖：只借概念（class/约束/状态/正反例）与 JSON 形状；
 *   - `observed` 是本轮新开的「观察态」容器：falsy 观察规则（FALSY-01）挂在 observed 下，
 *     只被 `scripts/falsy-scan.mjs` 读取，不进审计 findings。
 */

/** 规则本体版本（结构变化时递增；两段式，与插件版本 6.x 独立）。 */
export const ONTOLOGY_VERSION = '1.0'

/** 允许的 status。 */
export const RULE_STATUS = Object.freeze(['observed', 'active', 'deprecated'])
/** 允许的 kind：guard（守卫判据）、code（变更守护代码规则）、hint（怎么验提示族）、observation（观察态）。 */
export const RULE_KINDS = Object.freeze(['guard', 'code', 'hint', 'observation'])

/**
 * 登记册（静态真源之一；与现有真源的一致性由 validateRulesOntology 校验）。
 * @type {readonly { id: string, kind: string, status: string, title: string, source: string, hintClass?: string, description?: string, scanner?: string, examples?: { positive: string, negative: string } }[]}
 */
const RECORDS = Object.freeze([
  // ── 守卫参数形态判据（真源：src/guards/rules/param-rules.json）────────────────
  { id: 'PARAM-EXEC-01', kind: 'guard', status: 'active', title: '空的 shell 命令', source: 'src/guards/rules/param-rules.json', hintClass: 'param-field' },
  { id: 'PARAM-WRITE-01', kind: 'guard', status: 'active', title: '写文件调用缺少目标路径', source: 'src/guards/rules/param-rules.json', hintClass: 'param-field' },
  { id: 'PARAM-PATCH-01', kind: 'guard', status: 'active', title: '空的补丁体', source: 'src/guards/rules/param-rules.json', hintClass: 'param-field' },
  { id: 'CROSS-ARG-01', kind: 'guard', status: 'active', title: '同一调用原样重复', source: 'src/guards/rules/param-rules.json' },
  { id: 'CROSS-RETRY-01', kind: 'guard', status: 'active', title: '失败后原样重发', source: 'src/guards/rules/param-rules.json' },

  // ── 变更守护（真源：src/guards/change.js；提示族见 verify-hints）──────────────
  { id: 'CHANGE-01', kind: 'code', status: 'active', title: '删除测试文件', source: 'src/guards/change.js' },
  { id: 'CHANGE-02', kind: 'code', status: 'active', title: '整文件重写丢掉大部分守卫子句', source: 'src/guards/change.js', hintClass: 'wrong-fix' },
  { id: 'CHANGE-03', kind: 'code', status: 'active', title: '校验链消失', source: 'src/guards/change.js', hintClass: 'wrong-fix' },
  { id: 'CHANGE-04', kind: 'code', status: 'active', title: '重试/超时保护消失', source: 'src/guards/change.js', hintClass: 'wrong-fix' },
  { id: 'CHANGE-05', kind: 'code', status: 'active', title: '输入约束消失', source: 'src/guards/change.js', hintClass: 'wrong-fix' },
  { id: 'CHANGE-06', kind: 'code', status: 'active', title: '删掉的导出符号仍被别处使用', source: 'src/guards/change.js', hintClass: 'dangling-ref' },

  // ── 「怎么验」提示族（真源：src/report/verify-hints.js；按检查类登记）──────────
  { id: 'HINT-PARAM-FIELD', kind: 'hint', status: 'active', title: '参数四值（缺字段/空串/null/false 或 0）', source: 'src/report/verify-hints.js', hintClass: 'param-field' },
  { id: 'HINT-WRONG-FIX', kind: 'hint', status: 'active', title: '戳穿错误修法的用例', source: 'src/report/verify-hints.js', hintClass: 'wrong-fix' },
  { id: 'HINT-DANGLING-REF', kind: 'hint', status: 'active', title: '搜全部引用处逐个跑', source: 'src/report/verify-hints.js', hintClass: 'dangling-ref' },
  { id: 'HINT-BOUNDARY', kind: 'hint', status: 'active', title: '阈值本身与两侧值（AGENT-SEC 边界族）', source: 'src/report/verify-hints.js', hintClass: 'boundary' },
  { id: 'HINT-HOSTILE-INPUT', kind: 'hint', status: 'active', title: '特殊字符输入各跑一次（AGENT-SEC 注入族）', source: 'src/report/verify-hints.js', hintClass: 'hostile-input' },

  // ── 观察态（只进观察脚本，不进 findings/报告/指标）─────────────────────────
  {
    id: 'FALSY-01',
    kind: 'observation',
    status: 'observed',
    title: '显式 0 被当缺省（计数/阈值类标识符 || 数字默认值）',
    source: 'src/report/falsy-scan.js',
    scanner: 'scripts/falsy-scan.mjs',
    description: 'JS/TS 里 `<计数/阈值类标识符> || <数字>` 会把显式 0 当缺省；不含 ??（不塌缩 false/0）、不含字符串默认值。观察态：只出候选，不进 findings。',
    examples: {
      positive: 'const limit = opts.limit || 100',
      negative: 'const limit = opts.limit ?? 100',
    },
  },
])

/** 统一克隆：返回值与内部登记册脱钩（含 examples，避免外部一改就污染登记册）。 */
function cloneRule(rule) {
  return { ...rule, ...(rule.examples ? { examples: { ...rule.examples } } : {}) }
}

/** 全部登记条目（独立拷贝）。 */
export function listRules() {
  return RECORDS.map(cloneRule)
}

/** 按 id 取单条（独立拷贝，改返回值不影响登记册）；不存在返回 null。 */
export function getRule(id) {
  if (typeof id !== 'string') return null
  const rule = RECORDS.find(r => r.id === id)
  return rule ? cloneRule(rule) : null
}

/** 当前处于观察态（observed）的规则（独立拷贝，含 examples）。 */
export function observedRules() {
  return RECORDS.filter(r => r.status === 'observed').map(cloneRule)
}

/**
 * 某条规则是否允许进入审计 findings。
 * 预留口径：当前无生产调用方（仅本体自检/测试使用）；真正保证「观察态不进 findings」的是
 * falsy-scan 本身没接审计链路。observation（观察态）与 hint（「怎么验」提示族）都不是 findings 规则；
 * 只有 guard/code 且 status=active 的条目返回 true。
 */
export function isFindingRule(id) {
  const rule = getRule(id)
  if (rule === null) return false
  if (rule.kind !== 'guard' && rule.kind !== 'code') return false
  return rule.status === 'active'
}

/**
 * 读一个 refs 字符串数组字段：未声明（undefined）→ null（跳过该侧比对）；
 * 声明了但不是数组 / 含非字符串项 → 记错误（不静默跳过）。
 */
function readRefList(refs, key, errors) {
  const value = refs[key]
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    errors.push(`refs.${key} 必须是字符串数组（收到 ${value === null ? 'null' : typeof value}）`)
    return null
  }
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      errors.push(`refs.${key} 含非字符串/空项（${String(item)}）`)
      continue
    }
    ids.push(item)
  }
  return ids
}

/** 读 refs.guardTitles（[{ id, title }]）：未声明 → null；形状不对 → 记错误。返回 Map(id → title)。 */
function readGuardTitles(refs, errors) {
  const value = refs.guardTitles
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    errors.push(`refs.guardTitles 必须是 { id, title } 数组（收到 ${value === null ? 'null' : typeof value}）`)
    return null
  }
  const out = new Map()
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.title !== 'string') {
      errors.push('refs.guardTitles 含形状不对的项（需要 { id: string, title: string }）')
      continue
    }
    if (!out.has(entry.id)) out.set(entry.id, entry.title)
  }
  return out
}

/**
 * 读 refs.hintClassByRule（{ 规则id: 检查类 | null }，由调用方用 verify-hints 算好传入）：
 * 未声明 → null；形状不对 → 记错误。
 */
function readHintClassByRule(refs, errors) {
  const value = refs.hintClassByRule
  if (value === undefined) return null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push('refs.hintClassByRule 必须是 { 规则id: 检查类|null } 对象')
    return null
  }
  const out = Object.create(null)
  for (const [key, cls] of Object.entries(value)) {
    if (cls !== null && typeof cls !== 'string') {
      errors.push(`refs.hintClassByRule[${key}] 必须是字符串或 null`)
      continue
    }
    out[key] = cls
  }
  return out
}

/**
 * 确定性校验规则本体，并与现有真源交叉比对（防漂移）。
 *
 * 交叉比对分两向（只对调用方声明了的 refs 字段做）：
 *   - 真源 → 本体：真源里的 guard id / CHANGE id / 检查类必须在本体登记且 kind/status 正确；
 *   - 本体 → 真源：本体里的 ghost guard/code 条目、未知或重复的 hintClass、与 verify-hints 实际
 *     `ruleId → 检查类` 映射不一致的 hintClass、与 param-rules.json 不一致的 title，全部报错。
 *
 * `refs` 省略（或不传）时只做本体自检（形状/状态/重复/观察态），不做交叉比对——设计如此。
 * `refs` 为 null 容错成 `{}`；声明了但类型不对的 refs 字段直接报错。
 *
 * @param {any[]} [list] 待校验的登记册（默认静态 RECORDS）
 * @param {{ guardRuleIds?: string[], changeIds?: string[], hintClasses?: string[], guardTitles?: { id: string, title: string }[], hintClassByRule?: Record<string, string|null> }|null} [refs] 现有真源的清单（由调用方从真源算好传入）
 * @returns {{ ok: boolean, errors: string[], count: number }}
 */
export function validateRulesOntology(list = RECORDS, refs = {}) {
  /** @type {string[]} */
  const errors = []
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, errors: ['规则本体为空或不是数组'], count: 0 }
  }
  const r = refs !== null && typeof refs === 'object' && !Array.isArray(refs) ? refs : {}
  const seen = new Set()
  for (const rule of list) {
    if (rule === null || typeof rule !== 'object') {
      errors.push('存在非对象条目')
      continue
    }
    const id = typeof rule.id === 'string' ? rule.id : ''
    if (id.length === 0) errors.push('存在缺少 id 的条目')
    else if (seen.has(id)) errors.push(`规则 id 重复：${id}`)
    else seen.add(id)
    if (!RULE_KINDS.includes(rule.kind)) errors.push(`${id || '(无 id)'}：kind 非法（${String(rule.kind)}）`)
    if (!RULE_STATUS.includes(rule.status)) errors.push(`${id || '(无 id)'}：status 非法（${String(rule.status)}）`)
    if (typeof rule.title !== 'string' || rule.title.length === 0) errors.push(`${id || '(无 id)'}：缺 title`)
    if (typeof rule.source !== 'string' || rule.source.length === 0) errors.push(`${id || '(无 id)'}：缺 source`)
    if (rule.kind === 'observation') {
      if (rule.status !== 'observed' && rule.status !== 'deprecated') {
        errors.push(`${id}：observation 规则不能是 ${rule.status}（只允许 observed / deprecated，不得进 findings）`)
      }
      if (typeof rule.scanner !== 'string' || rule.scanner.length === 0) errors.push(`${id}：observation 缺 scanner`)
      if (!rule.examples || typeof rule.examples.positive !== 'string' || typeof rule.examples.negative !== 'string') {
        errors.push(`${id}：observation 必须带正/反例`)
      }
    }
  }

  // 读 refs（声明了但类型不对 → 报错，不静默跳过）
  const guardRuleIds = readRefList(r, 'guardRuleIds', errors)
  const changeIds = readRefList(r, 'changeIds', errors)
  const hintClasses = readRefList(r, 'hintClasses', errors)
  const guardTitles = readGuardTitles(r, errors)
  const hintClassByRule = readHintClassByRule(r, errors)

  const objects = list.filter(rule => rule !== null && typeof rule === 'object')
  const byId = new Map()
  for (const rule of objects) {
    if (typeof rule.id === 'string' && rule.id.length > 0 && !byId.has(rule.id)) byId.set(rule.id, rule)
  }

  // ── 真源 → 本体 ────────────────────────────────────────────────────────────
  if (guardRuleIds !== null) {
    for (const gid of guardRuleIds) {
      const rule = byId.get(gid)
      if (!rule) errors.push(`真源 param-rules.json 有 ${gid}，本体未登记`)
      else if (rule.kind !== 'guard' || rule.status !== 'active') errors.push(`${gid} 应为 guard/active，本体写的是 ${rule.kind}/${rule.status}`)
    }
  }
  if (changeIds !== null) {
    for (const cid of changeIds) {
      const rule = byId.get(cid)
      if (!rule) errors.push(`真源 CHANGE 规则有 ${cid}，本体未登记`)
      else if (rule.kind !== 'code' || rule.status !== 'active') errors.push(`${cid} 应为 code/active，本体写的是 ${rule.kind}/${rule.status}`)
    }
  }
  if (hintClasses !== null) {
    for (const cls of hintClasses) {
      const rule = objects.find(rule => rule.kind === 'hint' && rule.hintClass === cls)
      if (!rule) errors.push(`verify-hints 检查类 ${cls} 在本体未登记 hint 条目`)
    }
  }

  // ── 本体 → 真源（反向：ghost 条目 / 未知或重复 hintClass）──────────────────
  const guardSet = guardRuleIds === null ? null : new Set(guardRuleIds)
  const changeSet = changeIds === null ? null : new Set(changeIds)
  const hintClassSet = hintClasses === null ? null : new Set(hintClasses)
  /** @type {Map<string, string[]>} */
  const hintClassOwners = new Map()
  for (const rule of objects) {
    const id = typeof rule.id === 'string' ? rule.id : ''
    if (rule.kind === 'guard' && guardSet !== null && !guardSet.has(rule.id)) {
      errors.push(`本体登记了 ${id}（guard），但真源 param-rules.json 里没有（幽灵/陈旧条目）`)
    }
    if (rule.kind === 'code' && changeSet !== null && !changeSet.has(rule.id)) {
      errors.push(`本体登记了 ${id}（code），但真源 CHANGE 规则（src/guards/change.js）里没有（幽灵/陈旧条目）`)
    }
    if (rule.kind === 'hint') {
      const cls = rule.hintClass
      if (typeof cls !== 'string' || cls.length === 0) {
        errors.push(`hint 条目 ${id} 缺 hintClass`)
        continue
      }
      if (hintClassSet !== null && !hintClassSet.has(cls)) {
        errors.push(`hint 条目 ${id} 的检查类 ${cls} 不在 verify-hints 检查类里（${[...hintClassSet].join(' / ')}）`)
      }
      const owners = hintClassOwners.get(cls) ?? []
      owners.push(id)
      hintClassOwners.set(cls, owners)
    }
  }
  for (const [cls, owners] of hintClassOwners) {
    if (owners.length > 1) errors.push(`hintClass ${cls} 被多条 hint 条目重复登记：${owners.join('、')}`)
  }

  // ── 本体 → 真源（hintClass 与 verify-hints 实际 ruleId → 检查类 映射一致）──
  if (hintClassByRule !== null) {
    for (const rule of objects) {
      if (rule.kind === 'hint') continue
      const id = typeof rule.id === 'string' ? rule.id : ''
      if (id.length === 0) continue
      if (!Object.prototype.hasOwnProperty.call(hintClassByRule, id)) {
        errors.push(`refs.hintClassByRule 缺少 ${id} 的映射（调用方应对登记册里每条非 hint 规则算好 verify-hints 检查类）`)
        continue
      }
      const expected = hintClassByRule[id] ?? null
      const declared = typeof rule.hintClass === 'string' && rule.hintClass.length > 0 ? rule.hintClass : null
      if (expected !== declared) {
        errors.push(`${id}：本体 hintClass=${declared === null ? '(无)' : declared}，与 verify-hints 实际映射 ${expected === null ? '(无提示)' : expected} 不一致`)
      }
    }
  }

  // ── 本体 → 真源（title 漂移：仅在调用方传了 guardTitles 时比对）─────────────
  if (guardTitles !== null) {
    for (const [gid, title] of guardTitles) {
      const rule = byId.get(gid)
      if (!rule) continue // 未登记已由前向比对报错
      if (rule.title !== title) {
        errors.push(`${gid}：本体 title「${String(rule.title)}」与 param-rules.json「${title}」不一致`)
      }
    }
  }

  return { ok: errors.length === 0, errors, count: list.length }
}
