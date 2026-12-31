/**
 * 证据门槛（evidence gate，6.6.37 / 对标 RAGFlow agent-native database 的 evidence gate）。
 *
 * 它回答一个问题：**这一轮手头的证据，够不够支撑「项目现状」这类结论？**
 * 它的价值不在多送什么，而在**说清楚「不够」**——不够时明确写一句
 * 「[证据不足] 缺什么 → 下一步调用哪个工具」，而不是拿过期数据/无定位的线索
 * 冒充现状，也不是沉默。
 *
 * 四种状态（由坏到好）：
 *   none          还没有可用的审计结果（没跑过 / 读不到）→ 要提示
 *   insufficient  有数据但不可当现状用（已过期；或所有发现都没有可定位文件）→ 要提示
 *   partial       有数据但完整度/新鲜度未知，或有部分发现无定位 → 不提示（按现状用）
 *   sufficient    有数据、不过期、全部结论有定位 → 不提示
 *
 * 纪律：纯函数、纯确定性（不调用模型、不读盘、不看时间）；输入缺字段只降级不猜；
 * 只有 none / insufficient 才会产出提示行，其它状态返回空串（不增加注入噪音）。
 */

/** 证据门槛状态（有序：越靠前越差）。 */
export const GATE_STATES = Object.freeze(['none', 'insufficient', 'partial', 'sufficient'])

/** 下一步提示里的工具名。 */
export const GATE_NEXT_STEP = 'coderef_audit'

/**
 * @typedef {object} EvidenceSnapshot
 * @property {boolean} auditRan 是否有审计产物可读
 * @property {boolean|null} [stale] 数据是否已过期（null=未知）
 * @property {number|null} [findings] 发现总数（null=未知）
 * @property {number|null} [located] 其中带可定位文件的数量（null=未知）
 * @property {number|null} [files] 这次审计覆盖了多少文件（说明用，可缺）
 */

/** @param {unknown} v */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null
}

/**
 * 把报告探针的 `status()` 映射成证据快照（供 pre-step 的 readEvidenceGate 用）。
 *
 * `status()` 只有 `available / fresh / high / medium / low / totalFiles` 等：
 *   - available → auditRan；
 *   - fresh（true=一天内，false=超过一天，null=不知道时间）→ stale 反向映射；
 *   - high+medium+low 三个数都在 → findings 相加，否则 null；
 *   - located 无此信息 → null（不知道就说不知道，绝不当作「全部有定位」）。
 *
 * @param {any} status
 * @returns {EvidenceSnapshot}
 */
export function gateInputFromStatus(status) {
  if (status === null || typeof status !== 'object' || Array.isArray(status)) {
    return { auditRan: false, stale: null, findings: null, located: null, files: null }
  }
  const h = num(status.high)
  const m = num(status.medium)
  const l = num(status.low)
  const findings = h !== null && m !== null && l !== null ? h + m + l : null
  const stale = status.fresh === true ? false : status.fresh === false ? true : null
  return {
    auditRan: status.available === true,
    stale,
    findings,
    located: null,
    files: num(status.totalFiles),
  }
}

/**
 * 判定证据门槛。
 *
 * @param {EvidenceSnapshot|any} snapshot
 * @returns {{ state: 'none'|'insufficient'|'partial'|'sufficient', reason: string, nextStep: string, files: number|null, findings: number|null, located: number|null }}
 */
export function evaluateEvidenceGate(snapshot) {
  const input = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
  const files = num(input.files)
  const findings = num(input.findings)
  const located = num(input.located)
  const stale = input.stale === true ? true : input.stale === false ? false : null
  const nextStep = GATE_NEXT_STEP
  const base = { files, findings, located, nextStep }

  if (input.auditRan !== true) {
    return { state: 'none', reason: '还没有可用的审计结果（尚未运行或读不到产物）', ...base }
  }
  if (stale === true) {
    return { state: 'insufficient', reason: '最近一次审计已过期（数据不是现状）', ...base }
  }
  if (findings !== null && findings > 0 && located === 0) {
    return {
      state: 'insufficient',
      reason: `现有 ${findings} 条发现都没有可定位的文件，只能作线索、不能当已核实的结论`,
      ...base,
    }
  }
  // 有数据、不过期（或新鲜度未知）：
  if (stale === null) {
    return { state: 'partial', reason: '有审计数据，但无法确认是否仍是最新', ...base }
  }
  if (findings === null) {
    return { state: 'partial', reason: '有审计产物，但发现数量读不出来', ...base }
  }
  if (findings === 0) {
    return { state: 'sufficient', reason: '最近一次审计没有发现问题', ...base }
  }
  if (located === null) {
    return { state: 'partial', reason: `有 ${findings} 条发现，但无法确认是否每条都有可定位的文件`, ...base }
  }
  if (located < findings) {
    return {
      state: 'partial',
      reason: `${findings} 条发现里有 ${findings - located} 条没有可定位的文件`,
      ...base,
    }
  }
  return { state: 'sufficient', reason: `${findings} 条发现都有可定位的文件，且数据未过期`, ...base }
}

/**
 * 把门槛判定结果渲染成注入里的一行提示；只有 none / insufficient 才输出（其余返回空串）。
 *
 * @param {ReturnType<typeof evaluateEvidenceGate>|null|undefined} result
 * @returns {string}
 */
export function renderEvidenceGateLine(result) {
  if (result === null || typeof result !== 'object') return ''
  if (result.state !== 'none' && result.state !== 'insufficient') return ''
  const reason = typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : '证据不足'
  const nextStep = typeof result.nextStep === 'string' && result.nextStep.length > 0 ? result.nextStep : GATE_NEXT_STEP
  return `[证据不足] ${reason} → 下一步：\`${nextStep}\``
}
