/**
 * 规则本体 v0（6.7.5 / 借鉴 trustgraph-ai/trustgraph 的「本体是版本化数据 + 约束校验」）。
 *
 * 为什么要有：现在规则散在 4 处（`skills/coderef/references/rules.md`、`src/guards/rules/param-rules.json`、
 * `report/tech-plain.js` 的 RULE_PLAYBOOK、`report/verify-hints.js`），没有一处能回答
 * 「总共有哪些规则、各自什么状态、谁和谁对不上」。这里建一份**登记册（ontology registry）**：
 *   - 每条规则 = `id / kind / status / title / source / hintClass? / examples? / scanner?`；
 *   - `status`: `observed`（只进观察脚本，绝不进 findings/报告/指标）/ `active` / `deprecated`；
 *   - `validateRulesOntology()` 做纯函数确定性校验，并与现有真源交叉比对（`param-rules.json` 的 id、
 *     `CHANGE-01..06`、`verify-hints` 的检查类）——任何一边新增/改名而本体没跟，校验就红（防漂移）。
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

/** 全部登记条目（只读拷贝）。 */
export function listRules() {
  return RECORDS.map(r => ({ ...r, ...(r.examples ? { examples: { ...r.examples } } : {}) }))
}

/** 按 id 取单条；不存在返回 null。 */
export function getRule(id) {
  if (typeof id !== 'string') return null
  return RECORDS.find(r => r.id === id) ?? null
}

/** 当前处于观察态（observed）的规则。 */
export function observedRules() {
  return RECORDS.filter(r => r.status === 'observed').map(r => ({ ...r }))
}

/** 某条规则是否允许进入审计 findings（只有非 observation 且非 observed 的才允许）。 */
export function isFindingRule(id) {
  const rule = getRule(id)
  if (rule === null) return false
  if (rule.kind === 'observation') return false
  return rule.status !== 'observed' && rule.status !== 'deprecated'
}

/**
 * 确定性校验规则本体，并与现有真源交叉比对（防漂移）。
 *
 * @param {any[]} [list] 待校验的登记册（默认静态 RECORDS）
 * @param {{ guardRuleIds?: string[], changeIds?: string[], hintClasses?: string[] }} [refs] 现有真源的 id/类清单
 * @returns {{ ok: boolean, errors: string[], count: number }}
 */
export function validateRulesOntology(list = RECORDS, refs = {}) {
  /** @type {string[]} */
  const errors = []
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, errors: ['规则本体为空或不是数组'], count: 0 }
  }
  const seen = new Set()
  for (const r of list) {
    if (r === null || typeof r !== 'object') {
      errors.push('存在非对象条目')
      continue
    }
    const id = typeof r.id === 'string' ? r.id : ''
    if (id.length === 0) errors.push('存在缺少 id 的条目')
    else if (seen.has(id)) errors.push(`规则 id 重复：${id}`)
    else seen.add(id)
    if (!RULE_KINDS.includes(r.kind)) errors.push(`${id || '(无 id)'}：kind 非法（${String(r.kind)}）`)
    if (!RULE_STATUS.includes(r.status)) errors.push(`${id || '(无 id)'}：status 非法（${String(r.status)}）`)
    if (typeof r.title !== 'string' || r.title.length === 0) errors.push(`${id || '(无 id)'}：缺 title`)
    if (typeof r.source !== 'string' || r.source.length === 0) errors.push(`${id || '(无 id)'}：缺 source`)
    if (r.kind === 'observation') {
      if (r.status !== 'observed' && r.status !== 'deprecated') {
        errors.push(`${id}：observation 规则不能是 ${r.status}（只允许 observed / deprecated，不得进 findings）`)
      }
      if (typeof r.scanner !== 'string' || r.scanner.length === 0) errors.push(`${id}：observation 缺 scanner`)
      if (!r.examples || typeof r.examples.positive !== 'string' || typeof r.examples.negative !== 'string') {
        errors.push(`${id}：observation 必须带正/反例`)
      }
    }
  }
  // 与现有真源交叉比对（传了才比）
  if (Array.isArray(refs.guardRuleIds)) {
    for (const gid of refs.guardRuleIds) {
      const rule = list.find(r => r.id === gid)
      if (!rule) errors.push(`真源 param-rules.json 有 ${gid}，本体未登记`)
      else if (rule.kind !== 'guard' || rule.status !== 'active') errors.push(`${gid} 应为 guard/active，本体写的是 ${rule.kind}/${rule.status}`)
    }
  }
  if (Array.isArray(refs.changeIds)) {
    for (const cid of refs.changeIds) {
      const rule = list.find(r => r.id === cid)
      if (!rule) errors.push(`真源 CHANGE 规则有 ${cid}，本体未登记`)
      else if (rule.kind !== 'code' || rule.status !== 'active') errors.push(`${cid} 应为 code/active，本体写的是 ${rule.kind}/${rule.status}`)
    }
  }
  if (Array.isArray(refs.hintClasses)) {
    for (const cls of refs.hintClasses) {
      const rule = list.find(r => r.kind === 'hint' && r.hintClass === cls)
      if (!rule) errors.push(`verify-hints 检查类 ${cls} 在本体未登记 hint 条目`)
    }
  }
  return { ok: errors.length === 0, errors, count: list.length }
}
