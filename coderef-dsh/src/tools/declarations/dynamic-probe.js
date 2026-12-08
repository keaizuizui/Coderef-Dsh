/**
 * `coderef_dynamic_probe`：静态层动态信号探针（tool）。
 *
 * 内核实测字段（dynamic_probe.probe）：
 *   ok / project_path / tool / executed:false / files / counts:{dynamic_imports,
 *   registrations, indirect_lookups, entry_points} / 四个信号数组 / hints /
 *   summary:{total, message}
 *
 * 内核这不是 HEAVY_TOOLS，但"注意内核可能后台化"：buildArgs 仍强制
 * background:false，assert 拒绝 task_id/running。
 *
 * 空值闸门：`summary.total=0` 要写成"静态探针未发现信号（零执行，静态天然
 * 不完整）"，绝不能写成"没有动态行为/没问题"。`executed:true` 与零执行承诺
 * 矛盾，直接拒绝。
 */
import { createKernelTool } from '../factory.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const COUNT_KEYS = ['dynamic_imports', 'registrations', 'indirect_lookups', 'entry_points']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createDynamicProbeToolDefinition({ backend, projectRoot, timeoutMs = 180_000 }) {
  return createKernelTool(dynamicProbeToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function dynamicProbeToolSpec({ backend, projectRoot, timeoutMs = 180_000 }) {
  return {
    name: 'coderef_dynamic_probe',
    description: [
      '静态层动态信号探针：找动态导入、装饰器/注册工厂、间接查找、entry_points 等静态盲区信号。',
      '零执行——不 import、不 subprocess 被检项目代码，executed=false 是内核的承诺。',
      '返回的是"信号线索"而非确定结论：0 条信号只表示静态探针没发现，不等于没有动态行为。',
      '要判断"静态分析可能漏了哪些动态路径"就调用它，不要凭印象回答。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        include_tests: { type: 'boolean', description: '是否把测试目录算进来（默认 false）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_dynamic_probe',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      include_tests: typeof args?.include_tests === 'boolean' ? args.include_tests : false,
      background: false,
    }),
    assert: assertDynamicProbe,
    render: result => [{ type: 'text', text: shapeDynamicProbe(result) }],
  }
}

/**
 * 内容断言：字段齐全 + 计数自洽 + 零执行承诺 + 空值闸门。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDynamicProbe(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断动态探针是否执行' }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    return { ok: false, reason: '内核返回 running/task_id，探针尚未产出；不能把运行中当结果' }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '内核没有明确回答 ok:true，不能当作探针完成' }
  }
  if (result.executed !== false) {
    return { ok: false, reason: '内核声称执行了被检项目代码（executed≠false），与零执行承诺矛盾' }
  }
  if (!Number.isInteger(result.files) || result.files < 0) {
    return { ok: false, reason: '返回体缺少 files 扫描文件数，无法判断探针覆盖面' }
  }
  const counts = result.counts
  if (!isObject(counts)) {
    return { ok: false, reason: '返回体缺少 counts 计数块' }
  }
  for (const key of COUNT_KEYS) {
    if (!Number.isInteger(counts[key]) || counts[key] < 0) {
      return { ok: false, reason: `counts.${key} 不是非负整数，无法核对信号数量` }
    }
  }
  const summary = result.summary
  if (!isObject(summary) || !Number.isInteger(summary.total)) {
    return { ok: false, reason: '返回体缺少 summary.total，无法核对信号总量' }
  }
  const expected = COUNT_KEYS.reduce((sum, key) => sum + counts[key], 0)
  if (summary.total !== expected) {
    return { ok: false, reason: `summary.total=${summary.total} 与四类计数之和=${expected} 不一致` }
  }
  for (const key of COUNT_KEYS) {
    if (!Array.isArray(result[key])) {
      return { ok: false, reason: `返回体缺少 ${key} 数组，信号明细不可追溯` }
    }
    if (result[key].length > counts[key]) {
      return { ok: false, reason: `${key} 明细条数超过 counts.${key}，计数不可信` }
    }
  }
  if (result.files === 0 || summary.total === 0) {
    return {
      ok: true,
      summary: `静态探针未发现动态信号（扫描 ${result.files} 个文件，零执行）——不可评为"没有动态行为"`,
    }
  }
  return { ok: true, summary: `静态动态信号 ${summary.total} 条（扫描 ${result.files} 个文件，零执行）` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeDynamicProbe(result) {
  if (!isObject(result)) return '动态探针未返回结果。'
  const counts = isObject(result.counts) ? result.counts : {}
  const lines = [
    `动态探针（零执行）：扫描 ${result.files ?? '?'} 个文件，信号 ${result.summary?.total ?? '?'} 条。`,
    COUNT_KEYS.map(k => `${k}=${counts[k] ?? 0}`).join('，') + '。',
  ]
  if (result.summary?.total === 0 || result.files === 0) {
    lines.push('注意：这是"静态探针没发现信号"，不是"项目没有动态行为"。')
    lines.push('静态层对反射/反射式注册天然不完整，不可据此判定无风险。')
  }
  if (Array.isArray(result.hints) && result.hints.length > 0) {
    lines.push('线索（前 20 条）：')
    for (const hint of result.hints.slice(0, 20)) lines.push(`  - ${hint}`)
  }
  lines.push('以上只是待人工核对的线索，默认不写入知识图谱；executed=false 表示未执行被检项目代码。')
  return lines.join('\n')
}
