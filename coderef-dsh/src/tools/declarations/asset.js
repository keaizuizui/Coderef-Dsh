/**
 * coderef_asset — WorkflowAsset 资产化 / 查询 / 导出工具面（阶段十三 M1）。
 *
 * 本族最容易接坏的点：内核在"没有任何已固化资产"时仍返回 ok:true、
 * count:0、assets:[]，或在 get 一个不存在的资产时返回 ok:false + message。
 * 如果声明静默返回空，模型会把"零资产"读成"资产化状态健康"。因此这里的断言
 * 与渲染把零数据当一等公民：list/export 为空、get 找不到，都明确写
 * 「无资产/不可评」，绝不静默返回空列表。
 *
 * 走统一工厂（createKernelTool），buildArgs / assert / render / ctx 四道闸齐全。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_asset'
const ACTIONS = Object.freeze(['list', 'get', 'export', 'commit'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。错误一律带工具名。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildAssetArgs(args, ctx) {
  const action = args?.action === undefined || args?.action === null ? 'list' : args.action
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    throw new TypeError(`${NAME}: action 必须是 ${ACTIONS.join(' / ')} 之一，收到 ${JSON.stringify(action)}`)
  }
  const canonical = args?.canonical
  // get / commit 必须有 canonical；export 省略 canonical 表示导出全部；list 不需要。
  if ((action === 'get' || action === 'commit') && (typeof canonical !== 'string' || canonical.trim().length === 0)) {
    throw new TypeError(`${NAME}: action=${action} 必须提供非空 canonical`)
  }
  if (canonical !== undefined && canonical !== null && typeof canonical !== 'string') {
    throw new TypeError(`${NAME}: canonical 必须是字符串`)
  }
  const mapped = {
    project_path: ctx?.projectRoot,
    action,
    canonical: typeof canonical === 'string' ? canonical : '',
    background: false,
  }
  for (const key of ['description', 'template_code', 'patch_suggestion', 'migration_guide']) {
    const value = args?.[key]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new TypeError(`${NAME}: ${key} 必须是字符串`)
    }
    if (typeof value === 'string') mapped[key] = value
  }
  const blueprint = args?.blueprint
  if (blueprint !== undefined && blueprint !== null && !isObject(blueprint)) {
    throw new TypeError(`${NAME}: blueprint 必须是结构化对象（dict），收到 ${JSON.stringify(blueprint)}`)
  }
  if (isObject(blueprint)) mapped.blueprint = blueprint
  return mapped
}

/**
 * 终态断言。
 *
 * 要点：ok:true + 零资产是**合法终态**，但要留下可判读的 count/assets 字段，
 * 交给渲染层明确写"无资产/不可评"；running 与空壳结构一律拒绝。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertAsset(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断资产操作是否真的执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 资产操作仍在后台运行（task_id=${String(result.task_id)}），尚未产出终态` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `资产操作未执行：${String(result.error ?? '内核报错')}` }
  }

  const action = typeof result.action === 'string' ? result.action : ''

  // 业务性拒绝（防污染 / 资产未固化 / 找不到）是诚实终态，要交给渲染层说明。
  if (result.ok === false || result.found === false || result.solidified === false) {
    const why = typeof result.message === 'string' ? result.message
      : (typeof result.error === 'string' ? result.error : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核报告失败却没有说明原因` }
    return { ok: true, summary: `不可评：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }

  if (action === 'list' || action === 'export') {
    if (!Array.isArray(result.assets)) {
      return { ok: false, reason: `${NAME}: list/export 返回体缺少 assets 数组，无法判断是否有资产` }
    }
    if (typeof result.count !== 'number') {
      return { ok: false, reason: `${NAME}: list/export 返回体缺少 count，无法交叉核对资产条数` }
    }
    if (result.count !== result.assets.length) {
      return {
        ok: false,
        reason: `${NAME}: count=${result.count} 与 assets 实际 ${result.assets.length} 条不一致`,
      }
    }
    return {
      ok: true,
      summary: result.count === 0
        ? '无资产/不可评：当前项目没有任何已固化资产'
        : `列出 ${result.count} 项已固化资产`,
    }
  }
  if (action === 'get') {
    if (typeof result.found !== 'boolean' || !('asset' in result)) {
      return { ok: false, reason: `${NAME}: get 返回体缺少 found / asset，无法判断资产是否存在` }
    }
    return {
      ok: true,
      summary: result.found ? `资产「${String(result.canonical ?? '?')}」存在` : '无资产/不可评：该资产不存在',
    }
  }
  if (action === 'commit') {
    if (typeof result.solidified !== 'boolean') {
      return { ok: false, reason: `${NAME}: commit 返回体缺少 solidified，无法判断固化是否成立` }
    }
    return { ok: true, summary: `已固化资产「${String(result.canonical ?? '?')}」（${String(result.adoption_count ?? '?')} 个 workflow 采用）` }
  }
  return { ok: false, reason: `${NAME}: 无法识别的 action=${JSON.stringify(result.action)}` }
}

/**
 * 人话渲染。零数据一律显式写"无资产/不可评"。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderAsset(result) {
  if (!isObject(result)) return [{ type: 'text', text: '资产操作未返回结构化结果，无法评估。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `资产操作未执行：${String(result.error ?? '内核报错')}。无资产/不可评。` }]
  }
  if (result.ok === false || result.found === false || result.solidified === false) {
    const why = typeof result.message === 'string' ? result.message : String(result.summary ?? '内核未说明原因')
    return [{ type: 'text', text: `无资产/不可评：${why}` }]
  }

  const action = typeof result.action === 'string' ? result.action : 'list'
  if (action === 'list' || action === 'export') {
    const assets = Array.isArray(result.assets) ? result.assets : []
    if (assets.length === 0) {
      return [{ type: 'text', text: '无资产/不可评：当前项目没有任何已固化资产，无法对资产化状态作出评价。' }]
    }
    const lines = [`已固化资产 ${assets.length} 项：`]
    for (const asset of assets.slice(0, 30)) {
      lines.push(`- ${String(asset?.canonical ?? '?')}：${String(asset?.description ?? '')}（采用 ${String(asset?.adoption_count ?? '?')}）`.trimEnd())
    }
    if (assets.length > 30) lines.push(`…另有 ${assets.length - 30} 项未列出`)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (action === 'get') {
    const asset = result.asset
    if (!result.found || !isObject(asset)) {
      return [{ type: 'text', text: `无资产/不可评：资产「${String(result.canonical ?? '?')}」不存在，无法评估。` }]
    }
    return [{ type: 'text', text: [
      `资产「${String(asset.canonical ?? result.canonical ?? '?')}」存在：${String(asset.description ?? '')}`.trimEnd(),
      `采用 ${String(asset.adoption_count ?? '?')} 个 workflow；template_code ${asset.template_code ? '已提供' : '缺失（不可直接复刻）'}。`,
    ].join('\n') }]
  }
  if (action === 'commit') {
    return [{ type: 'text', text: result.solidified === true
      ? `已固化资产「${String(result.canonical ?? '?')}」：${String(result.adoption_count ?? '?')} 个 workflow 采用，证据已登记。`
      : `不可评：资产固化未成立（${String(result.message ?? '内核未说明原因')}）。` }]
  }
  return [{ type: 'text', text: `无资产/不可评：无法识别的资产 action=${JSON.stringify(result.action)}。` }]
}

export function assetToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「把某个设计固化成可复用的资产」「列一下已经沉淀了哪些资产」「导出 / 查一下某个资产」「资产化到哪一步了」时调用本工具。',
      'WorkflowAsset 资产化：action=list 列资产、get 查单个（支持别名）、export 导出、',
      'commit 固化设计（需 ≥2 个 workflow 采用且带 evidence，防污染；可选 blueprint，缺省自动从已验证 adopters 建骨架）。',
      '零资产会明确回答「无资产/不可评」，绝不把空列表读成"资产化状态良好"。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'list / get / export / commit（默认 list）。' },
        canonical: { type: 'string', description: '规范设计名（get / commit 必填；export 可省略表示全部）。' },
        description: { type: 'string', description: '一句话设计说明（commit 用）。' },
        template_code: { type: 'string', description: '可复制的骨架代码（commit 用）。' },
        patch_suggestion: { type: 'string', description: '迁移补丁建议（commit 用）。' },
        migration_guide: { type: 'string', description: '迁移指南（commit 用）。' },
        blueprint: { type: 'object', description: '结构化复刻蓝图（commit 可选，缺省自动构建骨架）。' },
      },
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildAssetArgs,
    assert: assertAsset,
    render: renderAsset,
  }
}

export function createAssetToolDefinition(options) {
  return createKernelTool(assetToolSpec(options)).definition
}
