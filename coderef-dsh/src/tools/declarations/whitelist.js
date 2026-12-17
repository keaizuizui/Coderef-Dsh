/**
 * 误报白名单 + 核心模块判定规则（whitelist）：只读工具。
 *
 * 白名单是"这条发现是误报，别再报"的记录；核心模块判定规则是"哪些目录
 * 算这个项目的主干"。两者都决定**评估的标尺**，所以写入口同样不接——
 * 让 AI 自己改标尺，它就能自己给自己开路。
 *
 * 只提供两个只读动作：
 *   - `list`          → 当前误报白名单条目（内核返回 `{count, entries}`）
 *   - `core_rules_get`→ 核心模块判定规则（内核返回 `{entry_files, core_names,
 *                        min_files}`）
 *
 * 内核的这两个回答形状**完全不同**（实测，非推断），所以断言要分别认，
 * 不能拿一个形状去套另一个。
 *
 * 修改白名单或核心模块规则必须由人工执行。
 */
import { createKernelTool } from '../factory.js'

/** 唯一允许的只读动作。写入动作（add / clear / core_rules_set / core_rules_reset）刻意不在其中。 */
export const WHITELIST_READ_ACTIONS = ['list', 'core_rules_get']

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
      '查看误报白名单与核心模块判定规则（只读）。',
      'action=list 看已登记的误报条目；action=core_rules_get 看核心模块判定规则'
      + '（入口文件名、强制核心模块名、文件数阈值）。',
      '这两样都是评估标尺，属于要人来拍板的事：修改白名单或核心模块规则必须由人工执行，'
      + '本工具不提供任何写入通道。',
      '想知道"这条告警为什么被放过 / 为什么这个目录算核心模块"时调用它。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: WHITELIST_READ_ACTIONS,
          description: '读取动作：list=误报白名单条目；core_rules_get=核心模块判定规则。修改需人工执行。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_whitelist',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const requested = args?.action
      // 未知 action 直接报错，不静默降级成 list：降级会让调用方以为读的是
      // 自己请求的那一项（例如 core_rules_get 拼错成 core_rules）却拿到白名单。
      if (requested !== undefined && !WHITELIST_READ_ACTIONS.includes(requested)) {
        throw new Error(
          `未知 action ${JSON.stringify(requested)}：只支持 ${WHITELIST_READ_ACTIONS.join(' / ')}；`
          + '修改白名单或核心模块规则必须由人工执行。',
        )
      }
      return {
        project_path: ctx.projectRoot,
        action: requested ?? 'list',
      }
    },
    assert: assertWhitelist,
    render: (result) => [{ type: 'text', text: shapeWhitelist(result) }],
  }
}

/**
 * 内容断言：白名单读到了东西。
 *
 * 内核的两个只读动作返回两种形状，分别断言：
 *   - `list`          → `{count, entries}`：`entries` 必须是数组，`count`
 *                       必须是数字且等于 `entries.length`。
 *   - `core_rules_get`→ `{entry_files, core_names, min_files}`：三个字段都要
 *                       在，且类型正确（两个数组 + 一个数字阈值）。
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
    reason: '返回体既没有 entries 白名单条目，也没有 entry_files/core_names/min_files 核心模块规则',
  }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeWhitelist(result) {
  if (result === null || typeof result !== 'object') return '白名单未返回结果。'

  if (Array.isArray(result.entries)) {
    const lines = [`误报白名单：${result.count ?? result.entries.length} 条已登记条目。`]
    if (result.entries.length === 0) {
      lines.push('当前没有登记任何误报条目——这条不能读成"没有误报"，只表示还没人登记过。')
      lines.push('运行时误报登记以项目内 `.coderef/dsh/false-positives.json` 为准（人跑 scripts/fp-entry.mjs 登记）。')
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
    lines.push('修改白名单需人工执行（本工具只读）；误报登记请用 scripts/fp-entry.mjs。')
    return lines.join('\n')
  }

  return [
    '核心模块判定规则：',
    `入口文件名（${result.entry_files?.length ?? 0}）：${(result.entry_files ?? []).join('、') || '（无）'}`,
    `强制核心模块名（${result.core_names?.length ?? 0}）：${(result.core_names ?? []).join('、') || '（无）'}`,
    `文件数阈值：≥ ${result.min_files ?? '?'} 个文件自动视为核心模块。`,
    '修改核心模块规则需人工执行（本工具只读）。',
  ].join('\n')
}
