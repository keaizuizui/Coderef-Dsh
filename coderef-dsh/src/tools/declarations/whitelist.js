/**
 * 误报白名单 + 核心模块判定规则（whitelist）：只读查询 + 受控的「用户授权后登记具体位置误报」。
 *
 * 白名单是"这条发现是误报，别再报"的记录；核心模块判定规则是"哪些目录
 * 算这个项目的主干"。两者都决定**评估的标尺**——让 AI 自己改标尺，它就能
 * 自己给自己开路。所以写入被收成一条受控通道：
 *
 *   - `list`          → 当前误报白名单条目（内核返回 `{count, entries}`）
 *   - `core_rules_get`→ 核心模块判定规则（内核返回 `{entry_files, core_names,
 *                        min_files}`）
 *   - `add`           → 在**用户明确授权后**登记一处具体位置（occurrence）误报。
 *                        由插件本地处理、不经内核：必须带 `user_authorization`
 *                        （用户在本会话最近消息中明确要求/同意登记的**原话片段**，≥6 字），
 *                        宿主用 pre-step 记录的会话真实用户消息核对：不是用户原话
 *                        片段/没有记录/缺授权/过短一律拒绝且不写盘。写入宿主 fp-store
 *                        （`.coderef/dsh/false-positives.json`），source='agent-authorized'，
 *                        审计字段（operator/authorization_source/authorization_note/
 *                        session_id）随条目落盘；指纹/定位/预算/防复活校验与
 *                        `scripts/fp-entry.mjs add` 同口径（共用 `report/fp-register.js`）。
 *                        只接受 occurrence：整条规则（rule）/整个文件（file）的宽口径登记、
 *                        内核旧白名单清除、核心模块规则修改仍必须由人工执行。
 *                        授权核对：宿主在每轮 pre-step 记录本会话真实用户消息
 *                        （只认 role=user 且 source.kind=user 的真人消息，见
 *                        `context/user-notice.js`），`add` 要求 `user_authorization`
 *                        规范化空白后 ≥6 字且是最近记录里某条用户消息的子串，否则拒绝。
 *                        已知边界：这是对宿主可见用户消息的文本核对，不是密码学签名，
 *                        也不是宿主人工确认；只能证明「用户在本会话最近消息里说过这段
 *                        原文」，不能证明用户理解/同意了登记带来的全部影响。
 *
 * 内核的两个只读回答形状**完全不同**（实测，非推断），所以断言要分别认，
 * 不能拿一个形状去套另一个。`add` 的返回体是第三种形状 `{ok:true, added:1, entry, total, note?}`，
 * 同样在断言里单独认。
 */
import { createKernelTool } from '../factory.js'
import { registerAgentAuthorizedFp } from '../../report/fp-register.js'
import { checkUserAuthorization } from '../../context/user-notice.js'

/** 只读动作（原样透传给内核）。 */
export const WHITELIST_READ_ACTIONS = ['list', 'core_rules_get']

/** 受控本地登记动作（不经内核，写宿主 fp-store）。 */
export const WHITELIST_ADD_ACTION = 'add'

/** 模型可见的全部动作枚举：写入动作（clear / core_rules_set / core_rules_reset）刻意不在其中。 */
export const WHITELIST_ACTIONS = [...WHITELIST_READ_ACTIONS, WHITELIST_ADD_ACTION]

/** 授权说明的最短字数：一句空泛的「可以」挡不住，要求引用用户原话片段（≥6 字，且须经宿主会话记录核对）。 */
export const WHITELIST_MIN_AUTHORIZATION_CHARS = 6

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createWhitelistToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(whitelistToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function whitelistToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_whitelist',
    description: [
      '查看误报白名单与核心模块判定规则，并在用户明确授权后登记具体位置的误报。',
      'action=list 看已登记的误报条目；action=core_rules_get 看核心模块判定规则'
      + '（入口文件名、强制核心模块名、文件数阈值）。',
      'action=add 登记一处具体位置（occurrence）误报：必须给 rule_id、file、line 或 snippet、'
      + 'reason（≥12 字）与 user_authorization（用户在本会话最近消息中明确要求/同意登记的原话片段，≥6 字，'
      + '例如用户说「把这条误报登记掉」就原样引用这一段）；宿主会用本会话真实用户消息记录核对，'
      + '不是用户原话片段、本会话没有用户消息记录、缺失或过短都会被拒绝，AI 不能自行编造授权文本，也不能自行豁免。'
      + '没有用户明确授权时不得填写。'
      + '登记写入项目内 .coderef/dsh/false-positives.json'
      + '（source=agent-authorized，随条目记录授权原文与会话，默认 180 天过期，受活跃条目上限与过滤占比预算约束）。',
      '整条规则（rule）/整个文件（file）的宽口径登记、清除内核旧白名单、修改核心模块判定规则'
      + '仍必须由人工执行（如 scripts/fp-entry.mjs add --kind rule|file --confirm-broad，或先提议再人工 promote）。',
      '想知道"这条告警为什么被放过 / 为什么这个目录算核心模块"时调用它。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: WHITELIST_ACTIONS,
          description: '动作：list=查看误报白名单条目；core_rules_get=查看核心模块判定规则；'
            + 'add=在用户明确授权后登记一处具体位置误报（仅 occurrence，写宿主 fp-store，不经内核）。'
            + '宽口径登记与核心模块规则修改需人工执行。',
        },
        rule_id: {
          type: 'string',
          description: 'add 必填：规则 ID，大写字母开头，3..49 位大写字母/数字/连字符（如 AGENT-SEC-36）。',
        },
        file: {
          type: 'string',
          description: 'add 必填：误报所在文件，相对项目根的路径（必须真实存在且留在项目根内，不接受绝对路径或 ..）。',
        },
        line: {
          type: 'integer',
          description: 'add 定位：误报所在行号（正整数）；与 snippet 至少给一个，snippet 优先用于在文件里定位。',
        },
        snippet: {
          type: 'string',
          description: 'add 定位：该行代码片段（优先用它在文件里定位；与 line 至少给一个）。',
        },
        reason: {
          type: 'string',
          description: 'add 必填：为什么这处是误报（至少 12 个字，写清判据为什么不成立，不要只复述告警）。',
        },
        user_authorization: {
          type: 'string',
          description: 'add 必填：用户在本会话最近消息里明确要求/同意（授权）登记这条误报的原话片段（至少 6 个字，'
            + '例如用户说「把这条误报登记掉」就引用这一段）。宿主会用本会话真实用户消息记录核对：'
            + '不是用户原话片段、会话没有用户消息记录、缺失或过短都会被拒绝；AI 不能自行编造或改写授权文本，'
            + '没有用户明确授权时不得填写。',
        },
        evidence: {
          type: 'string',
          description: 'add 可选：支持误报判断的证据（如调用形态、相关代码位置）。',
        },
        kind: {
          type: 'string',
          enum: ['occurrence'],
          description: 'add 可选：只支持 occurrence（具体位置，默认）；整条规则 rule / 整个文件 file 的宽口径登记需人工执行。',
        },
        expires_days: {
          type: 'integer',
          minimum: 1,
          maximum: 180,
          description: 'add 可选：登记有效期（天），1..180，默认 180；到期自动降级为只标注、不过滤。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_whitelist',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const requested = args?.action
      if (requested === WHITELIST_ADD_ACTION) {
        throw new Error(
          'action=add 由插件本地登记（写 .coderef/dsh/false-positives.json），不经内核，'
          + '不能走内核参数映射；请直接调用工具。',
        )
      }
      // 未知 action 直接报错，不静默降级成 list：降级会让调用方以为读的是
      // 自己请求的那一项（例如 core_rules_get 拼错成 core_rules）却拿到白名单。
      if (requested !== undefined && !WHITELIST_READ_ACTIONS.includes(requested)) {
        throw new Error(
          `未知 action ${JSON.stringify(requested)}：只支持 ${WHITELIST_ACTIONS.join(' / ')}；`
          + '宽口径登记与核心模块规则修改必须由人工执行。',
        )
      }
      return {
        project_path: ctx.projectRoot,
        action: requested ?? 'list',
      }
    },
    // 受控本地处理器：只接管 action=add，其余动作返回 null 照常走内核。
    handle: (args, exec, ctx) => {
      if (args?.action !== WHITELIST_ADD_ACTION) return null
      const sessionId = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : ''
      // 授权硬门：必须在写盘前核对 user_authorization 是本会话最近记录里
      // 真实用户消息的原话片段；没有可信会话、没有用户消息记录、文本不是
      // 用户原话（模型自编）一律拒绝，不进入 register、不写盘。
      const gate = checkUserAuthorization(sessionId, args?.user_authorization)
      if (!gate.ok) return { error: gate.reason }
      const outcome = registerAgentAuthorizedFp({ root: ctx?.projectRoot, input: args, sessionId })
      if (!outcome.ok) return { error: outcome.reason }
      return { result: outcome.result }
    },
    assert: assertWhitelist,
    render: (result) => [{ type: 'text', text: shapeWhitelist(result) }],
  }
}

/**
 * 内容断言：白名单读到了东西 / 受控登记确实落了条目。
 *
 * 三种形状分别断言：
 *   - `list`          → `{count, entries}`：`entries` 必须是数组，`count`
 *                       必须是数字且等于 `entries.length`。
 *   - `core_rules_get`→ `{entry_files, core_names, min_files}`：三个字段都要
 *                       在，且类型正确（两个数组 + 一个数字阈值）。
 *   - `add`           → `{ok:true, added:1, entry, total}`：必须是成功标记，
 *                       `entry.id` 非空，`total` 是 ≥1 的整数（证明条目已落表）。
 *
 * 任何一边形状不完整都算失败——半截的白名单读出来没有意义。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertWhitelist(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认白名单是否读到了' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    const message = typeof result.error === 'string' && result.error.length > 0 ? result.error : '内核未说明原因'
    return { ok: false, reason: `内核没有读出白名单：${message}` }
  }

  // 形状零：受控登记（action=add 的本地返回体）。
  if (result.ok === true && result.added !== undefined && !Array.isArray(result.entries)) {
    if (result.added !== 1) {
      return { ok: false, reason: `登记返回体的 added=${JSON.stringify(result.added)} 不是 1，无法确认写入了条目` }
    }
    const entry = result.entry
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id.length === 0) {
      return { ok: false, reason: '登记返回体缺少条目 id，无法确认误报条目已经写入' }
    }
    if (!Number.isInteger(result.total) || result.total < 1) {
      return { ok: false, reason: '登记返回体缺少 total 条目总数，无法确认误报登记表的规模' }
    }
    return { ok: true, summary: `误报已登记：${entry.id}（${typeof entry.rule_id === 'string' ? entry.rule_id : '?'}）` }
  }

  // 形状一：误报白名单条目。
  if (Array.isArray(result.entries)) {
    if (!Number.isInteger(result.count)) {
      return { ok: false, reason: '返回体缺少 count 计数，无法确认白名单规模' }
    }
    if (result.count !== result.entries.length) {
      return { ok: false, reason: `返回体的 count=${result.count} 与 entries 长度=${result.entries.length} 不一致` }
    }
    return { ok: true, summary: `误报白名单 ${result.count} 条` }
  }

  // 形状二：核心模块判定规则。
  if (result.entry_files !== undefined || result.core_names !== undefined || result.min_files !== undefined) {
    if (!Array.isArray(result.entry_files)) {
      return { ok: false, reason: '返回体缺少 entry_files 入口文件名列表，无法确认核心模块判定规则' }
    }
    if (!Array.isArray(result.core_names)) {
      return { ok: false, reason: '返回体缺少 core_names 强制核心模块名列表，无法确认核心模块判定规则' }
    }
    if (!Number.isFinite(result.min_files)) {
      return { ok: false, reason: '返回体缺少 min_files 文件数阈值，无法确认核心模块判定规则' }
    }
    return { ok: true, summary: `核心模块规则：入口 ${result.entry_files.length} 个` }
  }

  return {
    ok: false,
    reason: '返回体既没有 entries 白名单条目，也没有 entry_files/core_names/min_files 核心模块规则，'
      + '也不是 add 的成功登记回执',
  }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeWhitelist(result) {
  if (result === null || typeof result !== 'object') return '白名单未返回结果。'

  // 受控登记（action=add）的返回体：逐字段给结论与审计线索，不 JSON.stringify。
  if (result.ok === true && result.entry !== null && typeof result.entry === 'object'
    && !Array.isArray(result.entries) && !Array.isArray(result.entry_files)) {
    const entry = result.entry
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : '?'
    const ruleId = typeof entry.rule_id === 'string' && entry.rule_id.length > 0 ? entry.rule_id : '?'
    const file = typeof entry.file === 'string' && entry.file.length > 0 ? entry.file : '?'
    const lineHint = Number.isFinite(Number(entry.line_hint)) ? Number(entry.line_hint) : '?'
    const lines = [
      `已登记误报：${id}（规则 ${ruleId}，位置 ${file}:${lineHint}）。`,
      `指纹 ${typeof entry.fingerprint === 'string' && entry.fingerprint.length > 0 ? entry.fingerprint : '?'}；`
        + `来源 ${describeFpSource(entry.source)}；有效期至 ${typeof entry.expires_at === 'string' ? entry.expires_at : '?'}。`,
      `审计：操作者 ${typeof entry.created_by === 'string' ? entry.created_by : '?'}，`
        + `授权来源 ${typeof entry.authorization_source === 'string' ? entry.authorization_source : '?'}，`
        + `授权记录「${typeof entry.authorization_note === 'string' ? entry.authorization_note : ''}」`
        + `${typeof entry.session_id === 'string' && entry.session_id.length > 0 ? `，会话 ${entry.session_id}` : ''}。`,
      `当前误报登记共 ${Number.isInteger(result.total) ? result.total : '?'} 条（保存在项目内 .coderef/dsh/false-positives.json）；`
        + '下次报告/巡检会按指纹过滤这处发现，源码改动后指纹失配会自动恢复报告。',
    ]
    if (typeof result.note === 'string' && result.note.length > 0) lines.push(`预算：${result.note}`)
    return lines.join('\n')
  }

  if (Array.isArray(result.entries)) {
    const lines = [`误报白名单：${result.count ?? result.entries.length} 条已登记条目。`]
    if (result.entries.length === 0) {
      lines.push('当前没有登记任何误报条目——这条不能读成"没有误报"，只表示还没人登记过。')
      lines.push('运行时误报登记以项目内 `.coderef/dsh/false-positives.json` 为准'
        + '（人工用 scripts/fp-entry.mjs 登记；AI 在用户明确授权后可用本工具 action=add 登记具体位置）。')
    } else {
      const dirOnly = []
      const empty = []
      for (const entry of result.entries) {
        const hasDir = Boolean(entry?.dir)
        const hasMatch = Boolean(entry?.file) || Boolean(entry?.rule) || Boolean(entry?.category)
        if (hasDir && !hasMatch) dirOnly.push(entry)
        if (!hasDir && !hasMatch) empty.push(entry)
        const parts = []
        if (entry?.file) parts.push(`文件 ${entry.file}`)
        if (entry?.rule) parts.push(`规则 ${entry.rule}`)
        if (entry?.category) parts.push(`分类 ${entry.category}`)
        if (entry?.dir) parts.push(`目录 ${entry.dir}`)
        if (entry?.source) parts.push(`来源 ${describeFpSource(entry.source)}`)
        const note = hasDir && !hasMatch ? '（仅目录排除，不是误报登记）' : ''
        lines.push(`- ${parts.join('，') || JSON.stringify(entry)}${note}`)
      }
      // dir-only 条目最容易被误读成「这条误报被压掉了」：它只排除目录范围，
      // 三个匹配条件全空时不得再命中任何发现（否则整份报告会被吞掉）。
      if (dirOnly.length > 0) {
        lines.push(
          `注意：其中 ${dirOnly.length} 条只有 dir。它们只做目录级排除（不进图谱符号分析），`
          + '不登记误报；这些目录里的发现仍会照常报出来。',
        )
      }
      if (empty.length > 0) {
        lines.push(
          `注意：其中 ${empty.length} 条 file/rule/category/dir 全空，不匹配任何发现，`
          + '已按「无效条目」处理（不会再吞掉整份报告）。',
        )
      }
    }
    lines.push('修改误报白名单：AI 可在用户明确授权后调用 action=add 登记具体位置的误报（occurrence，'
      + '写 .coderef/dsh/false-positives.json，缺 user_authorization 会被拒绝）；'
      + '宽口径（整条规则/整个文件）与内核旧白名单修改仍需人工执行（scripts/fp-entry.mjs）。')
    return lines.join('\n')
  }

  return [
    '核心模块判定规则：',
    `入口文件名（${result.entry_files?.length ?? 0}）：${(result.entry_files ?? []).join('、') || '（无）'}`,
    `强制核心模块名（${result.core_names?.length ?? 0}）：${(result.core_names ?? []).join('、') || '（无）'}`,
    `文件数阈值：≥ ${result.min_files ?? '?'} 个文件自动视为核心模块。`,
    '修改核心模块规则需人工执行（本工具不提供核心模块规则的写入动作）。',
  ].join('\n')
}

/**
 * 误报来源的人话标签：让报告/列表能一眼区分「AI 获用户授权登记」与人工登记。
 * @param {unknown} source
 * @returns {string}
 */
export function describeFpSource(source) {
  const value = typeof source === 'string' ? source : ''
  if (value === 'agent-authorized') return 'agent-authorized（AI 获用户授权登记）'
  if (value === 'agent-proposal') return 'agent-proposal（模型提议、人工转正）'
  if (value === 'human') return 'human（人工登记）'
  if (value === 'migration') return 'migration（旧白名单迁移）'
  return value.length > 0 ? value : '未标注'
}
