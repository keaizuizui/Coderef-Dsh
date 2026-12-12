/**
 * coderef_intent_bind — 任务范围手动绑定的工具面（阶段六 M3）。
 *
 * 绑定状态由插件本地的 `src/intent/binding.js` 拥有：它写
 * `<project>/.coderef/dsh/intent/<session>.json`，判定幂等与冲突，且没有
 * "默认 L0"。内核不参与这件事，也不该参与——它看不到宿主会话。
 *
 * 这里的 spec 仍走统一的工具工厂（单一声明入口、统一内容断言），
 * 因此 factory 需要一个 backend 占位；该 backend 只把 buildArgs 的结果
 * 原样交回断言层，绝不调用内核。真正的动作发生在 buildArgs 里调用
 * `ctx.intentBinding.bind()` 的那一刻。
 */
import { join, resolve } from 'node:path'

import { loadIntents } from '../../intent/load.js'
import { createKernelTool } from '../factory.js'

/** tier 必须显式给出；不合法就报错，绝不回退到 L0。 */
export const INTENT_BIND_TIERS = ['L0', 'L1', 'L2']

function nonEmpty(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`coderef_intent_bind: ${field} 必须是非空字符串`)
  }
  return value
}

async function resolveIntentRecord(intentId, ctx) {
  const configured = ctx?.intentSet
  const supplied = typeof configured === 'function' ? configured() : configured
  if (supplied !== undefined && supplied !== null) {
    if (supplied instanceof Map) return supplied.get(intentId)
    if (typeof supplied?.byId?.get === 'function') return supplied.byId.get(intentId)
    if (supplied?.byId && typeof supplied.byId === 'object') return supplied.byId[intentId]
    if (Array.isArray(supplied.records)) return supplied.records.find(record => record?.id === intentId)
    if (Array.isArray(supplied.active)) return supplied.active.find(record => record?.id === intentId)
    throw new TypeError('coderef_intent_bind: intentSet 形状无法校验意图，拒绝绑定（fail-closed）')
  }

  const rootValue = typeof ctx?.projectRoot === 'function' ? ctx.projectRoot() : ctx?.projectRoot
  if (typeof rootValue !== 'string' || rootValue.trim().length === 0) {
    throw new TypeError('coderef_intent_bind: 缺少 projectRoot/intentSet，无法验证意图属于当前项目')
  }
  const intentDir = typeof ctx?.intentDir === 'string' && ctx.intentDir.trim().length > 0
    ? resolve(ctx.intentDir)
    : join(resolve(rootValue), 'intent')
  const loaded = await loadIntents(intentDir)
  return loaded.byId.get(intentId)
}

/**
 * 参数映射 = 真正的绑定动作。冲突结果原样交回，不静默覆盖。
 * 普通模型调用只能绑定 exec.agent.session.id，且意图 id/tier 必须属于当前项目。
 * 程序化维护调用可通过 ctx.trustedHost=true 显式绕过 session 相等检查；该标记
 * 只来自插件构造上下文，不能由工具参数或 exec.agent 自述注入。
 *
 * @param {any} args
 * @param {{ intentBinding?: any, intentSet?: any, intentDir?: string, trustedHost?: boolean }} ctx
 * @param {any} [exec]
 */
export async function buildBindArgs(args, ctx, exec) {
  const service = ctx?.intentBinding
  if (service === null || typeof service?.bind !== 'function') {
    throw new TypeError('coderef_intent_bind: 缺少 intentBinding.bind() 服务（绑定由插件本地 binding 落盘）')
  }
  const requestedSession = args?.session === undefined || args?.session === null
    ? ''
    : nonEmpty(args.session, 'session')
  const hostSessionValue = exec?.agent?.session?.id
  const hostSession = typeof hostSessionValue === 'string' && hostSessionValue.trim().length > 0
    ? hostSessionValue.trim()
    : ''
  if (ctx?.trustedHost !== true && hostSession.length === 0) {
    throw new TypeError('coderef_intent_bind: 缺少当前宿主会话 exec.agent.session.id，拒绝绑定')
  }
  if (ctx?.trustedHost !== true && requestedSession.length > 0 && requestedSession !== hostSession) {
    throw new TypeError(`coderef_intent_bind: 只能绑定当前会话 ${hostSession}，不能为其他 session ${requestedSession} 绑定`)
  }
  if (ctx?.trustedHost === true && requestedSession.length === 0) {
    throw new TypeError('coderef_intent_bind: session 必须是非空字符串')
  }
  const session = ctx?.trustedHost === true ? requestedSession : hostSession
  const intentId = nonEmpty(args?.intent_id, 'intent_id')
  const tier = args?.tier
  if (!INTENT_BIND_TIERS.includes(tier)) {
    throw new TypeError(`coderef_intent_bind: tier 必须显式给出 L0/L1/L2 之一（不默认 L0），收到 ${JSON.stringify(tier)}`)
  }
  const intent = await resolveIntentRecord(intentId, ctx)
  if (intent === undefined || intent === null) {
    throw new TypeError(`coderef_intent_bind: 意图 ${intentId} 不属于当前项目已加载意图，拒绝绑定`)
  }
  if (String(intent.tier ?? '') !== tier) {
    throw new TypeError(`coderef_intent_bind: 意图 ${intentId} 的 tier 为 ${String(intent.tier ?? '未知')}，与声明的 ${tier} 不匹配`)
  }
  // Binding is an execution-scope decision, not a maintenance override.
  // trustedHost only relaxes session selection for programmatic callers; it
  // must not activate proposed/open/retired intents.
  if (String(intent.status ?? '') !== 'confirmed') {
    throw new TypeError(`coderef_intent_bind: 意图 ${intentId} 的 status 为 ${String(intent.status ?? '未知')}，只有 confirmed/active 意图可以绑定`)
  }
  const workItemId = args?.work_item_id === undefined || args?.work_item_id === null
    ? ''
    : nonEmpty(args.work_item_id, 'work_item_id')
  // 唯一入口：B 的 bind()。幂等 / 冲突 / 不覆盖的语义都在那里。
  return service.bind(session, { intentId, tier, workItemId })
}

/** @param {any} result */
export function assertBindResult(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '绑定未成立：bind() 没有返回结果对象' }
  }
  if (result.ok === true) {
    const binding = result.binding
    if (binding === null || typeof binding !== 'object' || typeof binding.intent_id !== 'string') {
      return { ok: false, reason: 'bind() 报告成功但没有返回落盘后的绑定记录' }
    }
    const idempotent = result.idempotent === true ? '（幂等：沿用原绑定，未改写）' : ''
    return {
      ok: true,
      summary: `session ${binding.session} → ${binding.intent_id}/${binding.tier}${idempotent}`,
    }
  }
  if (result.conflict === true) {
    return { ok: false, reason: `绑定冲突：${String(result.reason ?? '已有绑定')}；已有绑定未被覆盖` }
  }
  return { ok: false, reason: `绑定未成立：${String(result.reason ?? 'bind() 返回 ok:false')}` }
}

/** @param {any} result */
export function renderBindResult(result) {
  if (result?.ok === true) {
    const binding = result.binding ?? {}
    return [
      `已绑定 session ${String(binding.session ?? '?')} → ${String(binding.intent_id ?? '?')}（${String(binding.tier ?? '?')}）`,
      `工作项：${String(binding.work_item_id ?? '') || '（无）'}`,
      `落盘：${String(binding.bound_at ?? '')}`,
      result.idempotent === true ? '重复声明，幂等返回，未改写已有绑定。' : '首次绑定，已写入磁盘。',
    ].join('\n')
  }
  return [
    `绑定未成立（ok=${String(result?.ok)}，conflict=${String(result?.conflict === true)}）。`,
    `原因：${String(result?.reason ?? '未知')}`,
    '已有绑定未被覆盖；如确需改绑，请先由人清除旧绑定。',
  ].join('\n')
}

/**
 * @param {object} [options]
 * @param {string | (() => string)} [options.projectRoot]
 * @param {any} [options.intentBinding] binding 服务 `{ bind, current, clear, read }`
 * @param {number} [options.timeoutMs]
 */
export function intentBindToolSpec({
  projectRoot, intentBinding, intentSet, intentDir, trustedHost = false, timeoutMs = 120_000,
} = {}) {
  // factory 需要一个 backend 才能走统一的断言 / 渲染路径。绑定是插件本地
  // 状态，这个 backend 只回传 buildArgs 的结果，不做任何内核调用。
  const localBackend = {
    async call(_name, mapped) {
      return mapped
    },
  }
  return {
    name: 'coderef_intent_bind',
    description: [
      '用户说「把这次会话和意图/工作项绑定起来」「后续所有写入都要能追溯到它」「开始某个任务前先绑定」时调用本工具。',
      '把会话显式绑定到一个任务意图：session / intent_id / tier / work_item_id。tier 必须明确给出 L0/L1/L2，不默认 L0。',
      '绑定是人的意图决策声明，AI 不得替代人发起绑定：只有人确认要开始某个任务时，才由人通过宿主调用；AI 可以提示人去绑定，但不得自行推断任务范围、也不得替人确认。',
      '同一会话已有不同 intent 时返回冲突原因，不静默覆盖。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '会话 id，由人 / 宿主给出，不是模型自述的角色或身份。' },
        intent_id: { type: 'string', description: '要绑定的意图 id，必须由人指定。' },
        tier: { type: 'string', enum: INTENT_BIND_TIERS, description: '任务层级 L0 / L1 / L2，必须显式给出，不默认 L0。' },
        work_item_id: { type: 'string', description: '治理工作项 id（可为空字符串）。' },
      },
      // Keep the existing schema contract. Even when the model repeats a
      // session id, buildArgs ignores it unless it equals the host session.
      required: ['session', 'intent_id', 'tier'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_intent_bind',
    timeoutMs,
    ctx: { backend: localBackend, projectRoot, intentBinding, intentSet, intentDir, trustedHost },
    // 跳过 factory 的默认 resolveArgs：默认路径会把 binding 服务换成
    // current() 得到的绑定记录，而这里需要的是服务本身的 bind()。
    // exec 必须继续传入：它是普通模型调用唯一可信的 session 来源。
    resolveArgs: (args, exec, ctx) => buildBindArgs(args, ctx, exec),
    buildArgs: buildBindArgs,
    assert: assertBindResult,
    render: result => [{ type: 'text', text: renderBindResult(result) }],
  }
}

/** @param {object} [options] */
export function createIntentBindToolDefinition(options) {
  return createKernelTool(intentBindToolSpec(options)).definition
}
