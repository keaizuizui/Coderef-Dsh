/**
 * dispatcher 计划卡（`coderef_plan`）—— 模型侧声明。
 *
 * 回答的是"要做这件事，接下来按什么顺序、调用哪些工具、哪一步需要人拍板"：
 * 输入意图，输出一张计划卡（链、步骤、预计工具数与时长、决策点）。
 * **纯规划不执行**——执行是另一个工具（coderef_execute）的事，卡片本身不动代码。
 *
 * 这张卡有两个不成功的形态，都必须被当成"没有计划"而不是"计划为空"：
 *   - 意图枚举不认识 → `status:"error"` + `error:"未知意图 ..."`；
 *   - 走自然语言意图层（intent_text）但没配 LLM Key 或置信度不够 →
 *     `status:"blocked"` / `"needs_confirmation"`，附 `router` 与 `fallback`。
 *
 * 断言检查的是**卡里真的列出了步骤**：有 plan_id、有非空 steps 数组、
 * 每一步都有 id 与 tool、步骤数与 estimated_tool_count 对得上、
 * 决策点是数组。一个"列不出步骤"的计划卡没有执行价值，判为未通过。
 */
import { createKernelTool } from '../factory.js'

/** 意图枚举，与内核 `core.dispatch_intents.INTENTS` 同源。 */
export const PLAN_INTENTS = ['probe', 'single_audit', 'recover', 'governance', 'asset', 'remind']

/** 意图的中文名，让模型把自然语言对到枚举上。 */
const INTENT_LABELS = {
  probe: 'L1 变更探查（提交前快速自查）',
  single_audit: '单次全量审计',
  recover: '上下文恢复（找回工具位置与既有约定）',
  governance: 'L2 架构治理（捋管线→诊断→定标→治理→验证→体检）',
  asset: 'L3 资产沉淀（创新识别→登记→固化）',
  remind: '纪律复盘（你忘了什么：记忆/守卫/图谱/产物）',
}

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算。
 * 计划卡只是读一份 YAML 链定义并写一张卡，不该继承那个上限。
 */
const TIMEOUT_CEILING_MS = 60_000

/**
 * 计划卡工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function planToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_plan',
    description: [
      '生成执行计划卡：输入意图，输出将执行的链、逐步骤、预计工具数与时长、以及需要用户决策的点。',
      '纯规划不执行——拿到卡后由人确认，再用 coderef_execute(plan_id=...) 执行。',
      '',
      '意图枚举：probe（L1 变更探查）/ single_audit（全量审计）/ recover（上下文恢复）/',
      'governance（L2 架构治理）/ asset（L3 资产沉淀）/ remind（纪律复盘）。',
      '也可以传 intent_text 用自然语言描述目标，由内核意图层选链——但这需要配置 LLM Key，',
      '未配置时会被明确阻断并给出回退建议，不会凭空编一条链。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          enum: [...PLAN_INTENTS],
          description: '要规划的任务意图，如 governance（L2 架构治理）/ probe（提交前自查）。',
        },
        intent_text: {
          type: 'string',
          description: '自然语言描述的目标（可选）。传了则走 LLM 意图层选链，需已配置 LLM Key；未配置时会被明确阻断。',
        },
        path: {
          type: 'string',
          description: '要规划的项目目录（相对项目根或绝对路径）。省略则用项目根。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_plan',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      }
      if (typeof args?.intent === 'string' && args.intent.length > 0) {
        mapped.intent = args.intent
      }
      if (typeof args?.intent_text === 'string' && args.intent_text.trim().length > 0) {
        mapped.intent_text = args.intent_text
      }
      return mapped
    },
    assert: assertPlan,
    render: renderPlan,
  }
}

/**
 * 内容断言：计划卡必须真的列出了步骤。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertPlan(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断计划是否真的生成了' }
  }

  if (result.status !== 'ok') {
    const router = isObject(result.router) ? result.router : {}
    const detail = String(result.error ?? router.reason ?? router.error ?? `status=${result.status}`)
    const fallback = typeof result.fallback === 'string'
      ? result.fallback
      : (typeof router.fallback === 'string' ? router.fallback : '')
    const candidates = Array.isArray(router.candidates) ? router.candidates.join('、') : ''
    const hints = []
    if (candidates) hints.push(`候选意图：${candidates}`)
    if (fallback) hints.push(fallback)
    return {
      ok: false,
      reason: `计划未生成（${result.status}）：${detail}${hints.length > 0 ? `；${hints.join('；')}` : ''}`,
    }
  }

  if (typeof result.plan_id !== 'string' || result.plan_id.length === 0) {
    return { ok: false, reason: '返回体缺少 plan_id，计划卡无法被执行工具引用' }
  }
  if (!Array.isArray(result.steps) || result.steps.length === 0) {
    return { ok: false, reason: '计划卡没有列出任何步骤（steps 为空），这张卡没有执行价值' }
  }
  for (const step of result.steps) {
    if (!isObject(step) || typeof step.id !== 'string' || step.id.length === 0) {
      return { ok: false, reason: '计划卡里有缺少 id 的步骤，步骤无法被引用' }
    }
    if (typeof step.tool !== 'string' || step.tool.length === 0) {
      return { ok: false, reason: `计划卡步骤「${step.id}」缺少 tool，无法确定这一步要调用什么` }
    }
  }

  if (typeof result.estimated_tool_count === 'number'
      && result.estimated_tool_count !== result.steps.length) {
    return {
      ok: false,
      reason: `计划卡自相矛盾：estimated_tool_count=${result.estimated_tool_count} 与实际步骤数 ${result.steps.length} 不一致`,
    }
  }
  if (!Array.isArray(result.decision_points)) {
    return { ok: false, reason: '返回体缺少 decision_points（需用户决策的点），无法知道哪一步要人来拍板' }
  }
  if (typeof result.intent !== 'string' || result.intent.length === 0) {
    return { ok: false, reason: '返回体缺少 intent，无法确认这张卡对应哪个任务意图' }
  }

  const decisionCount = result.decision_points.length
  return {
    ok: true,
    summary: `计划卡 ${result.plan_id}：${result.steps.length} 步`
      + `${decisionCount > 0 ? `，${decisionCount} 处需人工决策` : '，无人工决策点'}`,
  }
}

/**
 * 渲染：逐步骤列出，并明确"这只是计划"。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderPlan(result) {
  const steps = Array.isArray(result?.steps) ? result.steps : []
  const decisionPoints = Array.isArray(result?.decision_points) ? result.decision_points : []
  const intent = typeof result?.intent === 'string' ? result.intent : '?'
  const lines = []

  lines.push(`计划卡 ${result?.plan_id ?? '?'} · ${INTENT_LABELS[intent] ?? intent}`)
  lines.push(
    `${steps.length} 步，预计 ${result?.estimated_tool_count ?? steps.length} 个工具调用`
    + `${typeof result?.estimated_seconds === 'number' ? ` / 约 ${result.estimated_seconds} 秒` : ''}`,
  )
  lines.push('')

  for (const step of steps) {
    const fail = step?.fail === 'stop' ? '失败即停' : '失败继续'
    lines.push(`${step?.id ?? '?'} → ${step?.tool ?? '?'}（${fail}）`)
  }

  if (decisionPoints.length > 0) {
    lines.push('')
    lines.push('需要你决策的地方：')
    for (const point of decisionPoints) {
      lines.push(`- ${point?.step ?? '?'}：${point?.decision ?? '未说明'}`)
    }
  }

  lines.push('')
  lines.push(
    `这张卡只是计划，还没有执行任何一步。确认后用 coderef_execute(plan_id=${result?.plan_id ?? '?'}) 执行。`,
  )
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
