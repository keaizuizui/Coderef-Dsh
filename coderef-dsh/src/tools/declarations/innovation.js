/**
 * coderef_innovation — 创新识别工具面（阶段十三 M1，资产与创新工具族）。
 *
 * 声明走统一工厂（src/tools/factory.js:createKernelTool）：buildArgs / assert /
 * render / ctx 四道闸一道不少。内核 schema 以 coderef-ai/core/tools_manifest.py
 * 的 coderef_innovation 为准；本声明强制 background=false，因为工具默认后台化会
 * 返回 {status:'running', task_id}，那不是结论，断言层必须把它挡在模型之外。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_innovation'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。所有校验错误都带工具名，便于模型定位是哪个工具拒绝了它。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildInnovationArgs(args, ctx) {
  const intent = args?.intent
  if (intent !== undefined && intent !== null && typeof intent !== 'string') {
    throw new TypeError(`${NAME}: intent 必须是字符串（空字符串表示查全部意图）`)
  }
  const minAdoption = args?.min_adoption
  if (minAdoption !== undefined && minAdoption !== null && (
    typeof minAdoption !== 'number' || !Number.isFinite(minAdoption)
    || minAdoption < 0 || minAdoption > 1
  )) {
    throw new TypeError(`${NAME}: min_adoption 必须是 0–1 之间的有限数字（采用率），收到 ${JSON.stringify(minAdoption)}`)
  }
  return {
    project_path: ctx?.projectRoot,
    intent: typeof intent === 'string' ? intent : '',
    min_adoption: typeof minAdoption === 'number' ? minAdoption : 0,
    // 默认后台化只会给 task_id；同步执行才拿得到可核验的结论。
    background: false,
  }
}

/**
 * 终态断言：running 不是结论，空壳成功体也不是结论。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertInnovation(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断创新识别是否真的跑过` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 创新识别仍在后台运行（task_id=${String(result.task_id)}），尚未产出结论，不能当结果渲染` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `创新识别未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message
      : (typeof result.summary === 'string' ? result.summary : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核拒绝识别却没有说明原因` }
    return { ok: true, summary: `创新识别未执行：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }

  if (!Array.isArray(result.workflows)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 workflows 数组，无法确认识别范围覆盖了哪些 workflow` }
  }
  if (typeof result.total_workflows !== 'number') {
    return { ok: false, reason: `${NAME}: 返回体缺少 total_workflows，无法核对识别规模` }
  }
  if (!Array.isArray(result.designs) || !Array.isArray(result.gaps)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 designs / gaps 数组，设计清单与传播缺口不可判读` }
  }
  if (result.total_workflows !== result.workflows.length) {
    return {
      ok: false,
      reason: `${NAME}: total_workflows=${result.total_workflows} 与 workflows 实际 ${result.workflows.length} 条不一致`,
    }
  }
  return {
    ok: true,
    summary: `识别 ${result.total_workflows} 个 workflow：设计 ${result.designs.length} 项，传播缺口 ${result.gaps.length} 处`,
  }
}

/**
 * 人话渲染：识别到什么、缺什么，零数据时如实说"未识别"，不杜撰结论。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderInnovation(result) {
  const lines = []
  if (!isObject(result)) return [{ type: 'text', text: '创新识别未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `创新识别未执行：${String(result.error ?? '内核报错')}。本次没有得到任何结论。` }]
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message : String(result.summary ?? '内核未说明原因')
    return [{ type: 'text', text: `创新识别未执行：${why}。本次没有得到任何结论。` }]
  }

  const workflows = Array.isArray(result.workflows) ? result.workflows : []
  const designs = Array.isArray(result.designs) ? result.designs : []
  const gaps = Array.isArray(result.gaps) ? result.gaps : []
  if (workflows.length === 0) {
    lines.push('未识别到任何 workflow 与创新设计：这是"未识别"，不代表项目没有创新，也不代表识别成功。')
  } else {
    lines.push(`创新识别：覆盖 ${result.total_workflows ?? workflows.length} 个 workflow，识别到 ${designs.length} 项设计、${gaps.length} 处传播缺口。`)
  }
  if (designs.length > 0) {
    lines.push('')
    for (const design of designs.slice(0, 20)) {
      lines.push(`- 设计 ${String(design?.canonical ?? design?.name ?? '?')}：采用 ${String(design?.adoption_count ?? design?.adoption ?? '?')}，${String(design?.description ?? '')}`.trimEnd())
    }
    if (designs.length > 20) lines.push(`…另有 ${designs.length - 20} 项设计未列出`)
  }
  if (gaps.length > 0) {
    lines.push('')
    for (const gap of gaps.slice(0, 20)) {
      lines.push(`- 缺口 [${String(gap?.severity ?? gap?.type ?? '?')}] ${String(gap?.detail ?? gap?.reason ?? gap?.message ?? '')}`.trimEnd())
    }
  }
  lines.push('')
  lines.push('注：识别基于确定性静态信号；未命中不代表不存在，设计是否值得固化仍需人判断。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function innovationToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「这个项目有哪些设计上的创新」「哪些做法没人跟进、传播不到位」「看下创新点和缺口」时调用本工具。',
      '创新识别：按意图（prompt / validation / retry / orchestration）分组，',
      '把理想清单与实际实现对照，并通过设计注册表归一化命名，输出 workflow / 设计 / 传播缺口的结构化清单。',
      '只报确定性识别到的设计，未命中不杜撰；是否固化成资产由人决定。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: '只查指定意图（空 = 查全部）。' },
        min_adoption: { type: 'number', description: '最小采用率过滤（0–1，默认 0）。' },
      },
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildInnovationArgs,
    assert: assertInnovation,
    render: renderInnovation,
  }
}

export function createInnovationToolDefinition(options) {
  return createKernelTool(innovationToolSpec(options)).definition
}
