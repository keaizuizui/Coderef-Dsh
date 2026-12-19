/**
 * coderef-dsh 配置模块（唯一真源）。
 *
 * 为什么单独抽成一个模块：
 * 1. `Config` 原来是个空 typedef，45 个键全靠在 `index.js` 里 `options.xxx` 临时兜默认值。
 *    想知道「有哪些开关、默认是什么」必须把 4000 行 index.js 读一遍——这个信息本不该藏在那儿。
 * 2. 默认值散在各处，同一个键在两处兜不同的默认（例如 dream 相关），读的人无从判断哪个生效。
 * 3. 加一个新开关时没有「必须声明」的地方，于是开关越加越多、越加越像隐藏功能。
 *
 * 本文件只做三件事：声明（DEFAULTS）、归一（normalizeConfig）、判断（needsHumanConfirm）。
 * 不读文件、不读环境变量、不碰 ctx——纯函数，好测。
 */

/**
 * 「要不要人看一眼」的策略。
 *
 * 这三个值不是程度差别，是**责任归属**的差别：
 *
 * - `auto`（默认）**AI 自己往前走，不等人。**
 *   理由：分析器对大多数问题已经有结论（例如「设计并存 → 保留，不建议收敛」），
 *   把它列成「等你拿主意」等于让人给机器的判断盖章，人不但没获得信息，还多了一次点击。
 *   选这个模式的用户，认的是「你说什么我信什么，出事我看记录」。
 *
 * - `review` **要人确认才推进。**
 *   适合要把治理结论当交付物、需要留签字痕迹的场合。
 *
 * - `strict` **要人确认，且 AI 一律不得自签。**
 *   比 review 多一层：连「AI 代你确认」这条路也堵掉（需要配好 roles 映射，
 *   否则连人也判不出来——那种情况下闸不生效，见 guards/gov-confirm.js 的说明）。
 *
 * 为什么默认选 `auto` 而不是 `review`：
 * 一个工具如果默认要求人确认，实际结果是**人不确认、AI 也不敢动**，事情停在中间。
 * 那些「待确认 2 条」攒了两周没人管，就是这么来的。
 * 默认放行、留痕可查，比默认拦住、等人来看更接近真实使用。
 */
export const CONFIRM_MODES = /** @type {const} */ (['auto', 'review', 'strict'])

/** 缺省配置：读不到任何配置时的行为。 */
export const DEFAULTS = {
  /** @type {'auto'|'review'|'strict'} 要不要人看一眼 */
  confirm: 'auto',
  /**
   * 审计怎么跑：auto = 检测到代码变化就自动增量扫描；manual = 只在人调工具时扫。
   *
   * 为什么要有这个开关：自动扫描会真的去读文件、跑 11 个检测器。
   * 它本身不消耗 LLM 额度（audit/scan 是确定性检查），但要占 CPU 与磁盘 IO，
   * 而且有些项目不希望后台有个东西替它把磁盘读一遍。
   * 这个选择权必须交出去，不能替人默认打开。
   */
  auditAuto: /** @type {'auto'|'manual'} */ ('auto'),
}

/**
 * 把用户配置归一成「一定可用」的形状。
 *
 * 原则：**配错了不抛异常，退回默认并给一条 warning。**
 * 插件配置写错导致整个宿主起不来，比「配置没生效」严重得多——
 * 后者用户看日志就知道，前者用户只会以为软件坏了。
 *
 * @param {any} raw 用户在 cordis.patch.yml 里写的那一坨
 * @returns {{ confirm: 'auto'|'review'|'strict', auditAuto: 'auto'|'manual', warnings: string[] }}
 */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  /** @type {string[]} */
  const warnings = []

  // auditAuto 独立归一，和 confirm 互不影响——两个开关是两件事：
  // confirm 管「要不要人点头」，auditAuto 管「后台要不要自己去扫」。
  const auditAuto = normalizeAuditAuto(input.auditAuto, warnings)

  // 别名收一下：写 true/false 的人多半想表达「要不要看」，不该被当成配置错误。
  //   confirm: true  → review（要看）
  //   confirm: false → auto  （不看）
  let confirm = input.confirm
  if (confirm === true) confirm = 'review'
  else if (confirm === false) confirm = 'auto'

  if (confirm === undefined || confirm === null || confirm === '') {
    return { confirm: DEFAULTS.confirm, auditAuto, warnings }
  }

  const value = String(confirm).trim().toLowerCase()
  if (!CONFIRM_MODES.includes(/** @type {any} */ (value))) {
    warnings.push(
      `confirm 只能是 ${CONFIRM_MODES.join(' / ')}（或 true/false），收到 ${JSON.stringify(input.confirm)}；` +
      `已按默认 ${DEFAULTS.confirm} 处理`,
    )
    return { confirm: DEFAULTS.confirm, auditAuto, warnings }
  }
  return { confirm: /** @type {any} */ (value), auditAuto, warnings }
}

/**
 * 归一 auditAuto。
 *
 * 接受 auto / manual，也接受布尔与 on/off 别名——和 confirm 一样，
 * 写布尔值的人不该被当成配错。
 *
 * @param {any} raw
 * @param {string[]} warnings 直接往里追加，调用方统一打日志
 * @returns {'auto'|'manual'}
 */
function normalizeAuditAuto(raw, warnings) {
  if (raw === undefined || raw === null || raw === '') return DEFAULTS.auditAuto
  if (typeof raw === 'boolean') return raw ? 'auto' : 'manual'
  const value = String(raw).trim().toLowerCase()
  if (value === 'auto' || value === 'manual') return /** @type {any} */ (value)
  // 兼容常见写法：on/off、always/never
  if (value === 'on' || value === 'always') return 'auto'
  if (value === 'off' || value === 'never') return 'manual'
  warnings.push(
    `auditAuto 只能是 auto / manual（或 true/false、on/off），收到 ${JSON.stringify(raw)}；` +
    `已按默认 ${DEFAULTS.auditAuto} 处理`,
  )
  return DEFAULTS.auditAuto
}

/**
 * 自动审计要不要在这次执行：只有 auditAuto=auto 才自动。
 *
 * @param {string} auditAuto
 * @returns {boolean}
 */
export function shouldAutoAudit(auditAuto) {
  return auditAuto === 'auto'
}

/**
 * 给侧栏/配置说明用的一句话。
 *
 * @param {string} auditAuto
 * @returns {string}
 */
export function describeAuditPolicy(auditAuto) {
  return auditAuto === 'manual'
    ? '审计只在你自己触发时跑（不占后台资源）'
    : '代码变了就自动扫一遍（只扫改动附近，不动就不跑）'
}

/**
 * 这个策略下，推进治理状态是否必须先由人签字。
 *
 * @param {string} confirm
 * @returns {boolean}
 */
export function needsHumanConfirm(confirm) {
  return confirm === 'review' || confirm === 'strict'
}

/**
 * 这个策略下，AI 是否被禁止自签（连「代你确认」都不许）。
 *
 * @param {string} confirm
 * @returns {boolean}
 */
export function forbidsSelfSign(confirm) {
  return confirm === 'strict'
}

/**
 * 给侧栏/注入用的一句话：这个模式实际意味着什么。
 *
 * 为什么要一句话：开关名字（auto/review/strict）对人没有信息量，
 * 用户需要知道的是「那我现在要不要管事」。
 *
 * review 必须补那半句「没配 roles 时实际等同 auto」：`guards/gov-confirm.js`
 * 判不出谁是「人」时会放行（否则连人都会被拒，治理工具没法用）。只写
 * 「会等你」会让用户以为自己不点就卡住，实际 AI 一路往前——那是假承诺。
 *
 * @param {string} confirm
 * @returns {string}
 */
export function describePolicy(confirm) {
  if (confirm === 'review') {
    return '治理结论要你点头才推进（会等你）；没配 roles 时判不出谁是人，实际等同 auto'
  }
  if (confirm === 'strict') {
    return '要你点头，且 AI 不能代你签（会等你）；没配 roles 时这道闸会拒绝所有推进'
  }
  return '不用你点头，AI 自己往下走（记录照留）'
}
