/**
 * 项目边界（scope）：只读工具。
 *
 * `.coderef/scope.json` 是"什么算这个项目范围内"的**单一事实源**。它决定
 * 哪些路径不进扫描、哪些库不进检索——也就是决定了审计能看到什么。
 *
 * **写入口不接。** 边界不是模型能自己定的：让 AI 改 scope 等于让它自己划
 * 标准自己判分（6X 接入矩阵的判定："AI 只写 .proposals/，人确认生效"）。
 * 所以这个声明只提供 `action=list` 一个只读动作，参数里没有任何写入语义；
 * 修改范围必须由人手工执行。
 *
 * 内核的真实回答（实测，非推断）：
 * `{scope_path, version, rules:[...], counts:{exclude_glob,include_override,
 *   ignore_lib}, note, status:"ok", tool:"coderef_scope", action:"list"}`
 *
 * 注意这里**没有 `ok` 字段**——scope 用 `status:"ok"` 表达成功。断言要按
 * 内核的真实契约来，不能照抄别的工具的形状。
 */
import { createKernelTool } from '../factory.js'

/** 唯一允许的只读动作。写入动作（add / remove）刻意不在其中。 */
export const SCOPE_READ_ACTIONS = ['list']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createScopeToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(scopeToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function scopeToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_scope',
    description: [
      '查看项目范围边界（.coderef/scope.json）：当前排除了哪些路径模式、忽略了哪些第三方库。',
      '这是只读工具：范围决定审计能看到什么，属于需要人来拍板的事，'
      + '修改范围必须由人工执行，本工具不提供任何写入通道。',
      '想知道"这个项目为什么没扫到某个目录"时调用它。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: SCOPE_READ_ACTIONS,
          description: '读取动作，目前只有 list（列出全部范围规则）。修改范围需人工执行。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_scope',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: ctx.projectRoot,
      // 只透传只读动作。模型即使拼出写入动作名，也到不了内核。
      action: SCOPE_READ_ACTIONS.includes(args?.action) ? args.action : 'list',
    }),
    assert: assertScope,
    render: (result) => [{ type: 'text', text: shapeScope(result) }],
  }
}

/**
 * 内容断言：范围规则必须真的读到了。
 *
 * 逐字段检查：`scope_path` 指明规则文件在哪、`rules` 是数组、`counts` 是
 * 各类规则的对象。少任何一项都无法说明"范围是什么"。
 *
 * 空的规则列表是**合法状态**（"还没配置任何排除规则"），不是静默失败——
 * 所以它通过断言，但渲染时必须说清是"未配置"，不能让读的人以为"范围已收紧"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertScope(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认范围规则是否读到了' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    const message = typeof result.error === 'string' && result.error.length > 0 ? result.error : '内核未说明原因'
    return { ok: false, reason: `内核没有读出范围规则：${message}` }
  }
  if (typeof result.scope_path !== 'string' || result.scope_path.length === 0) {
    return { ok: false, reason: '返回体缺少 scope_path，无法确认范围规则文件的位置' }
  }
  if (!Array.isArray(result.rules)) {
    return { ok: false, reason: '返回体缺少 rules 数组，无法确认当前有哪些范围规则' }
  }
  if (result.counts === null || typeof result.counts !== 'object') {
    return { ok: false, reason: '返回体缺少 counts 规则分类计数，无法确认范围规则的构成' }
  }
  const kinds = ['exclude_glob', 'include_override', 'ignore_lib']
  const missing = kinds.filter(kind => !Number.isInteger(result.counts[kind]))
  if (missing.length > 0) {
    return { ok: false, reason: `返回体的 counts 缺少规则类型计数：${missing.join('/')}` }
  }
  const total = kinds.reduce((sum, kind) => sum + result.counts[kind], 0)
  if (total !== result.rules.length) {
    return { ok: false, reason: `返回体的 counts 合计=${total} 与 rules 长度=${result.rules.length} 不一致` }
  }
  return { ok: true, summary: `范围规则 ${result.rules.length} 条` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeScope(result) {
  if (result === null || typeof result !== 'object') return '范围规则未返回结果。'
  // render 是可被单独调用的：缺 rules 的输入不该让渲染层抛异常。
  if (!Array.isArray(result.rules)) return '这次没有可展示的范围规则。'
  const counts = result.counts ?? {}
  const lines = [
    `范围规则文件：${result.scope_path ?? '?'}（version ${result.version ?? '?'}）`,
    `共 ${result.rules.length} 条：`
    + `exclude_glob ${counts.exclude_glob ?? 0}，ignore_lib ${counts.ignore_lib ?? 0}，`
    + `include_override ${counts.include_override ?? 0}。`,
  ]
  if (result.rules.length === 0) {
    lines.push('当前未配置任何范围规则——扫描与检索覆盖全项目（这不是"范围已收紧"）。')
  } else {
    for (const rule of result.rules) {
      const reason = typeof rule?.reason === 'string' && rule.reason.length > 0 ? `（${rule.reason}）` : ''
      lines.push(`- ${rule?.kind ?? '?'} ${rule?.pattern ?? '?'}${reason}`)
    }
  }
  if (typeof result.note === 'string' && result.note.length > 0) {
    lines.push(`边界说明：${result.note}`)
  }
  lines.push('修改范围规则需人工执行（本工具只读）。')
  return lines.join('\n')
}
