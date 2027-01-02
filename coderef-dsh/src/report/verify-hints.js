/**
 * 「怎么验」提示（verify-hints，6.7.2 / 借鉴 astra-playbook 的「按任务选检查」）。
 *
 * 报告不只说「哪有问题、怎么修」，再加一行**建议怎么验证修得对不对**——
 * 按规则族给一句最小验证动作（五类：参数缺字段 / 错误的修法 / 悬空引用 / 边界阈值 /
 * 注入类输入），**未归类的规则不出这一行**（宁缺勿编，与「未定位只作线索」同口径）。
 *
 * 纪律：
 *   - 纯映射、纯函数（按规则号前缀/枚举匹配，不逐条写 66 条，维护面小）；
 *   - 措辞一律是「建议验证」——这是还没执行的验证动作，**不是**「已验证」；
 *   - 与 `coderef_verify_findings`（复核一条 finding 的证据是否成立）不是同一件事：
 *     这里的提示回答的是「修完之后拿什么输入去试」；
 *   - 规则号缺失/不认识的 → 返回空串（调用方不输出那一行，旧输出不受影响）。
 */

/** 检查类（五类 + 变更守卫专用的两类，便于测试与文档对照）。 */
export const VERIFY_CHECK_CLASSES = Object.freeze([
  'param-field',
  'wrong-fix',
  'dangling-ref',
  'boundary',
  'hostile-input',
])

/**
 * 规则族 → 检查类 → 一句验证动作（按顺序首条命中即止）。
 * @type {{ check: string, match: RegExp, hint: string }[]}
 */
const HINT_RULES = [
  {
    // 参数形态判据：缺字段 / 空串 / null / 显式 false 或 0 塌缩成同一种
    check: 'param-field',
    match: /^PARAM-[A-Z]+-\d+$/,
    hint: '把「缺字段 / 空串 / null / 显式 false 或 0」几种输入各跑一遍：确认缺字段被拒、空串不被当成合法值，别让「没传」和「传了假值」塌缩成同一结果。',
  },
  {
    // 变更守卫：整文件重写丢子句 / 校验链消失 / 重试超时保护消失 / 输入约束消失
    check: 'wrong-fix',
    match: /^CHANGE-0[2-5]$/,
    hint: '除原例外再补一个「能戳穿错误修法」的用例；回归要先确认检查在修改前会失败、修改后通过。',
  },
  {
    // 删掉的导出符号仍被引用
    check: 'dangling-ref',
    match: /^CHANGE-06$/,
    hint: '搜出该导出符号的全部引用处，逐个跑一遍现有调用或类型检查；确认没有悬空引用再收工。',
  },
  {
    // 预算 / 超时 / 限流 / 长任务上限：测阈值本身与两侧值
    check: 'boundary',
    match: /^AGENT-SEC-(?:11|25|26|70)$/,
    hint: '取阈值本身与两侧值（如 上限−1 / 上限 / 上限+1、超时前 / 后各一次）各跑一遍：确认边界含不含、超时 / 限流 / 预算是否真的触发。',
  },
  {
    // 注入 / 执行 / 路径穿越 / 反序列化类：用带特殊字符的输入各跑一次
    // （6.7.3：去掉 AGENT-SEC-64 SSRF——它的验证是「内网/元数据地址是否被拒」，不是特殊字符；
    //  宁缺勿编，SSRF 族暂不给提示。补上同族 23/31/32/62。）
    check: 'hostile-input',
    match: /^AGENT-SEC-(?:0[67]|23|30|31|32|33|34|35|36|37|38|39|42|45|53|55|60|62|63|66|PT|LMEXEC)$/,
    hint: '用带特殊字符的输入（引号、分号、`$()`、`../`、`<script>` 等）各跑一次：确认内容被当成数据（被转义 / 参数化 / 校验），而不是命令、路径或模板。',
  },
]

/**
 * @param {unknown} ruleId
 * @returns {{ check: string, hint: string }|null}
 */
export function verifyHintInfo(ruleId) {
  if (typeof ruleId !== 'string' || ruleId.trim().length === 0) return null
  const id = ruleId.trim()
  for (const rule of HINT_RULES) {
    if (rule.match.test(id)) return { check: rule.check, hint: rule.hint }
  }
  return null
}

/**
 * 给一条 finding 规则号取「怎么验」那行的正文；未归类/无规则号 → 空串（不出行）。
 * @param {unknown} ruleId
 * @returns {string}
 */
export function verifyHintFor(ruleId) {
  const info = verifyHintInfo(ruleId)
  return info === null ? '' : info.hint
}
