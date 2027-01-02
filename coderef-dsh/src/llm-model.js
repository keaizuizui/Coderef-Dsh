/**
 * CodeRef 的 LLM 模型来自「DSH 辅助模型（auxiliary-model）」体系。
 * 6.7.11 起插件**不再保存任何模型偏好**（旧的 `~/.coderef/dsh-llm.json` 概念已移除），
 * 模型由用户在 DSH 设置里自己选：
 *
 *   - 任务声明：`bindCoderefAuxiliary(ctx)` 经宿主自己的静态方法
 *     `AuxiliaryModel.bindSlot(ctx, task, 'bundle')` 声明任务 `coderef`
 *     （`defaultModel: 'auxiliary'` = 沿用 DSH 设置里的「默认辅助模型」）。
 *     用户可在「设置 → 模型」改默认辅助模型，或在插件设置页的任务模型控件里
 *     单独给 CodeRef 选；偏好行由组合包 cordis.patch.yml 的
 *     `auxiliary-model-coderef`（`@deepseek-ai/dsh-auxiliary-model/slot`）提供。
 *     L0-0005：这里不 import 任何 @deepseek-ai/*，只通过服务实例的
 *     `svc.constructor.bindSlot` 调宿主已加载类上的方法。
 *   - 解析：`slot.resolve(primary, signal)`（异步）→ `{ route: { provider, model } }`；
 *     primary 取宿主 `agentDefaultModel.currentSelection()`（拿不到就不传）。
 *   - 只有当路由的 provider 在 `LLM_SUPPORTED_PROVIDERS` 里、且能从宿主
 *     `credentials.resolve(apiKeyRef)` 解析出非空凭据时，才给内核 spawn 注入
 *     `CODEREF_MODEL / CODEREF_PROVIDER / CODEREF_BASE_URL / CODEREF_API_KEY`；
 *   - 其它情况一律不覆盖（`env: null`），内核走自己的 env / 配置文件 / 默认，绝不抛。
 *
 * 安全边界：凭据值只出现在内存 env 里，**不写盘、不打印、不进 view / HTTP 响应**。
 * 纯 Node，不 import 任何 @deepseek-ai/*（L0-0005）；模块顶层没有 I/O。
 */
import { readService } from './skill/host.js'

/**
 * 宿主通道白名单：只有这里列出的 provider（及其 `-vision` 变体，如 `opencode-go-vision`）
 * 才允许被翻译成内核 env。`apiKeyRefs` 依次找：宿主 `credentials.resolve(ref)` → 环境变量 `env[ref]`。
 * `deepseek-account`（DeepSeek 账号，x-dsh-auth-token）与其它未列 provider 一律 unsupported（不覆盖）。
 */
export const LLM_SUPPORTED_PROVIDERS = Object.freeze({
  'opencode-go': Object.freeze({
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKeyRef: 'OPENCODE_GO_API_KEY',
    apiKeyRefs: Object.freeze(['OPENCODE_GO_API_KEY']),
    label: 'opencode-go（OpenAI 兼容）',
  }),
  'deepseek-official': Object.freeze({
    // DSH 的 deepseek-official 适配器走 Messages（https://api.deepseek.com/anthropic）；
    // CodeRef 内核是 OpenAI 兼容 SDK，走官方 OpenAI 兼容端点 /v1（同一个 API key）。
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyRef: 'CODEREF_API_KEY',
    apiKeyRefs: Object.freeze(['CODEREF_API_KEY', 'DEEPSEEK_API_KEY']),
    label: 'DeepSeek API（官方 OpenAI 兼容）',
  }),
  sensenova: Object.freeze({
    baseUrl: 'https://token.sensenova.cn/v1',
    apiKeyRef: 'SENSENOVA_API_KEY',
    apiKeyRefs: Object.freeze(['SENSENOVA_API_KEY']),
    label: 'SenseNova（OpenAI 兼容）',
  }),
})

/** 「+ 自动识图」变体的 provider 后缀（dsh-vision-router 生成 `<provider>-vision`，模型 id 同源）。 */
export const VISION_PROVIDER_SUFFIX = '-vision'

/** 向 DSH 辅助模型声明的任务（task id 必须与 patch 行 `auxiliary-model-<id>` 的后缀一致）。 */
export const CODEREF_AUXILIARY_TASK = Object.freeze({
  id: 'coderef',
  label: 'CodeRef：梦 / Wiki / 人话报告等',
  defaultModel: 'auxiliary',
  defaultEffort: 'inherit',
})

/** 单次 `slot.resolve` 的等待上限；超时按解析失败降级（env: null）。 */
export const AUXILIARY_RESOLVE_TIMEOUT_MS = 8000

function specForProvider(provider) {
  if (typeof provider !== 'string') return null
  if (Object.prototype.hasOwnProperty.call(LLM_SUPPORTED_PROVIDERS, provider)) return LLM_SUPPORTED_PROVIDERS[provider]
  if (provider.endsWith(VISION_PROVIDER_SUFFIX)) {
    const base = provider.slice(0, -VISION_PROVIDER_SUFFIX.length)
    if (Object.prototype.hasOwnProperty.call(LLM_SUPPORTED_PROVIDERS, base)) return LLM_SUPPORTED_PROVIDERS[base]
  }
  return null
}

function isSupportedProvider(provider) {
  return specForProvider(provider) !== null
}

function errorText(error) {
  return String(error?.message ?? error)
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return ''
}

/** 归一 `{ provider, model }`；不合法（非对象 / 缺字段 / 空串）返回 null。 */
function normalizeTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = firstString(value.provider)
  const model = firstString(value.model)
  if (!provider || !model) return null
  return { provider, model }
}

/**
 * 向 DSH 声明 CodeRef 的辅助模型任务（`page='bundle'`：控件渲染在声明方组合包的设置页）。
 * 宿主没有 auxiliaryModel 服务 / 类上没有 bindSlot / 调用抛错 → 返回 null（退化为不覆盖 env）。
 * @param {any} ctx 插件上下文
 * @returns {{ resolve: (primary?: any, signal?: AbortSignal) => Promise<any> } | null}
 */
export function bindCoderefAuxiliary(ctx) {
  try {
    const svc = readService(ctx, 'auxiliaryModel')
    const bind = svc && svc.constructor && svc.constructor.bindSlot
    if (typeof bind !== 'function') return null
    const slot = bind.call(svc.constructor, ctx, { ...CODEREF_AUXILIARY_TASK }, 'bundle')
    return slot && typeof slot.resolve === 'function' ? slot : null
  } catch {
    return null
  }
}

/** 归一 `listProviders()` 的松散形状（字符串或对象）为 `{ provider, providerName }`。 */
export function normalizeProviders(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    let provider = ''
    let providerName = ''
    if (typeof entry === 'string') {
      provider = entry.trim()
      providerName = provider
    } else if (entry && typeof entry === 'object') {
      provider = firstString(entry.provider, entry.id, entry.name)
      providerName = firstString(entry.displayName, entry.providerName, entry.name, provider)
    }
    if (provider.length === 0) continue
    out.push({ provider, providerName: providerName || provider })
  }
  return out
}

/** 归一 `listModels(provider)` 的松散形状（字符串或对象）为 `{ id, name }`。 */
export function normalizeModels(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    let id = ''
    let name = ''
    if (typeof entry === 'string') {
      id = entry.trim()
      name = id
    } else if (entry && typeof entry === 'object') {
      id = firstString(entry.id, entry.model, entry.name)
      name = firstString(entry.name, entry.displayName, id)
    }
    if (id.length === 0) continue
    out.push({ id, name: name || id })
  }
  return out
}

/**
 * 收集宿主模型目录为选项（通用工具，不参与模型选择——选择权在 DSH 辅助模型）。
 * 读不到/出错不抛：尽量给 warning。
 * @param {{ ctx?: any }} [options]
 * @returns {Promise<{ options: Array<{ provider: string, providerName: string, model: string, name: string, supported: boolean }>, warning?: string }>}
 */
export async function collectLlmOptions({ ctx } = {}) {
  const llm = readService(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { options: [] }
  }
  let rawProviders
  try {
    rawProviders = await llm.listProviders()
  } catch (error) {
    return { options: [], warning: `读取宿主模型 provider 失败：${errorText(error)}` }
  }
  const options = []
  const warnings = []
  for (const entry of normalizeProviders(rawProviders)) {
    let rawModels
    try {
      rawModels = await llm.listModels(entry.provider)
    } catch (error) {
      warnings.push(`${entry.provider}: ${errorText(error)}`)
      continue
    }
    const supported = isSupportedProvider(entry.provider)
    for (const model of normalizeModels(rawModels)) {
      options.push({
        provider: entry.provider,
        providerName: entry.providerName,
        model: model.id,
        name: model.name,
        supported,
      })
    }
  }
  return warnings.length > 0 ? { options, warning: `读取宿主模型目录部分失败：${warnings.join('；')}` } : { options }
}

/**
 * 纯函数：决定辅助模型解析出的目标模型能不能被插件侧翻译成内核 env。
 *   无目标 → none；provider 不在白名单 → unsupported（不悄悄改选别的模型）。
 * @param {{ provider?: any, model?: any } | null | undefined} target
 */
export function resolveLlmPlan(target) {
  const normalized = normalizeTarget(target)
  if (!normalized) return { kind: 'none' }
  const spec = specForProvider(normalized.provider)
  if (spec === null) {
    const supported = Object.keys(LLM_SUPPORTED_PROVIDERS).join(' / ')
    const warning = normalized.provider === 'deepseek-account'
      ? 'provider "deepseek-account"（DeepSeek 账号）用账号登录凭据（x-dsh-auth-token），CodeRef 内核走 OpenAI 兼容 API key，暂无法直连；请在 DSH 设置里把「默认辅助模型」或 CodeRef 任务模型选为 DeepSeek API（deepseek-official）、opencode-go 或 SenseNova（当前回退到环境变量）'
      : `provider "${normalized.provider}" 暂不支持由 CodeRef 插件侧接管（支持 ${supported} 及其 ${VISION_PROVIDER_SUFFIX} 变体），未覆盖内核 LLM 配置`
    return { kind: 'unsupported', target: normalized, warning }
  }
  return { kind: 'ok', target: normalized, spec }
}

/**
 * 纯函数：把 resolved plan + 凭据值翻成内核 spawn env。
 * 只有 plan.kind === 'ok' 且 credentialValue 非空才产出；否则 null（= 不覆盖）。
 * 返回的 env 只交给 spawn（内存），调用方不得打印/落盘。
 * @param {{ plan?: any, credentialValue?: any }} [input]
 * @returns {{ env: { CODEREF_MODEL: string, CODEREF_PROVIDER: 'openai', CODEREF_BASE_URL: string, CODEREF_API_KEY: string } } | null}
 */
export function buildLlmEnv({ plan, credentialValue } = {}) {
  if (!plan || plan.kind !== 'ok' || !plan.spec || !plan.target) return null
  const credential = typeof credentialValue === 'string' ? credentialValue.trim() : ''
  if (credential.length === 0) return null
  if (typeof plan.target.model !== 'string' || plan.target.model.trim().length === 0) return null
  return {
    env: {
      CODEREF_MODEL: plan.target.model,
      CODEREF_PROVIDER: 'openai',
      CODEREF_BASE_URL: plan.spec.baseUrl,
      CODEREF_API_KEY: credential,
    },
  }
}

function extractCredentialValue(resolved) {
  if (typeof resolved === 'string') return resolved.trim()
  if (resolved && typeof resolved === 'object' && typeof resolved.value === 'string') return resolved.value.trim()
  return ''
}

/**
 * 按支持表的 apiKeyRefs 依次解析凭据：先宿主 `credentials.resolve(ref)`，再环境变量 `env[ref]`。
 * 返回 '' 表示都没拿到（调用方按「不覆盖」处理）。绝不打印/落盘。
 */
async function resolveCredentialForSpec({ ctx, spec }) {
  const refs = Array.isArray(spec?.apiKeyRefs) && spec.apiKeyRefs.length > 0
    ? spec.apiKeyRefs
    : (typeof spec?.apiKeyRef === 'string' && spec.apiKeyRef.length > 0 ? [spec.apiKeyRef] : [])
  let credentials = null
  try { credentials = readService(ctx, 'credentials') } catch { credentials = null }
  for (const ref of refs) {
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const value = extractCredentialValue(await credentials.resolve(ref))
        if (value.length > 0) return value
      } catch { /* 继续下一个来源 */ }
    }
    const fromEnv = envString(ref)
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  }
  return ''
}

function envString(name) {
  const raw = process.env[name]
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return value.length > 0 ? value : null
}

/** 未覆盖时对现有内核 env 的真实回显（缺字段就是 null，不编）。 */
function envFallbackEffective() {
  return {
    provider: envString('CODEREF_PROVIDER'),
    model: envString('CODEREF_MODEL'),
    baseUrl: envString('CODEREF_BASE_URL'),
    source: 'env-fallback',
  }
}

/**
 * 经任务槽向 DSH 辅助模型要路由。绝不抛：失败时 { target: null, warning }。
 * @param {{ slot?: any, primary?: { provider: string, model: string } | undefined }} [input]
 * @returns {Promise<{ target: { provider: string, model: string } | null, warning: string }>}
 */
async function resolveAuxiliaryRoute({ slot, primary } = {}) {
  if (!slot || typeof slot.resolve !== 'function') {
    return { target: null, warning: 'DSH 辅助模型不可用（宿主未提供 auxiliaryModel 服务），模型覆盖未生效' }
  }
  try {
    const resolved = await slot.resolve(primary, AbortSignal.timeout(AUXILIARY_RESOLVE_TIMEOUT_MS))
    const route = resolved && typeof resolved === 'object' ? resolved.route : null
    const target = normalizeTarget(route)
    if (!target) return { target: null, warning: 'DSH 辅助模型未返回可用的 provider/model 路由，模型覆盖未生效' }
    return { target, warning: '' }
  } catch (error) {
    return { target: null, warning: `解析 DSH 辅助模型失败：${errorText(error)}，模型覆盖未生效` }
  }
}

/**
 * 异步综合：读宿主当前主模型（供辅助模型回退用）→ 任务槽解析辅助模型路由 →
 * 宿主凭据 → 内核 env 与页面视图。任何宿主服务缺失/抛错都无害退化（env: null，不抛）。
 * 返回的 `view` 与 `options` 不含任何凭据值；`view.preference` 恒为 null（不再有本地偏好）。
 *
 * @param {{ ctx?: any, slot?: any }} [input] slot 来自 `bindCoderefAuxiliary(ctx)`
 * @returns {Promise<{ env: Record<string, string> | null, view: { dshCurrent: { provider: string, model: string } | null, preference: null, effective: any }, options: any[] }>}
 */
export async function resolveLlmForHost({ ctx, slot } = {}) {
  let primary
  try {
    const defaults = readService(ctx, 'agentDefaultModel')
    if (defaults && typeof defaults.currentSelection === 'function') {
      primary = normalizeTarget(await defaults.currentSelection()) ?? undefined
    }
  } catch {
    primary = undefined
  }

  const { target, warning: routeWarning } = await resolveAuxiliaryRoute({ slot, primary })
  const plan = resolveLlmPlan(target)

  let credentialValue = ''
  let credentialWarning = ''
  if (plan.kind === 'ok') {
    try {
      credentialValue = await resolveCredentialForSpec({ ctx, spec: plan.spec })
    } catch {
      credentialValue = ''
    }
    if (credentialValue.length === 0) {
      const refs = Array.isArray(plan.spec.apiKeyRefs) && plan.spec.apiKeyRefs.length > 0
        ? plan.spec.apiKeyRefs.join(' / ')
        : String(plan.spec.apiKeyRef ?? '')
      credentialWarning = `未在宿主 credentials / 环境变量中解析到凭据 ${refs}，模型覆盖未生效`
    }
  }

  const env = plan.kind === 'ok' ? (buildLlmEnv({ plan, credentialValue })?.env ?? null) : null

  let effective
  if (env !== null) {
    effective = {
      provider: plan.target.provider,
      model: plan.target.model,
      baseUrl: plan.spec.baseUrl,
      source: 'auxiliary',
    }
  } else {
    effective = envFallbackEffective()
    const warning = plan.kind === 'unsupported' ? plan.warning : (plan.kind === 'ok' ? credentialWarning : routeWarning)
    if (warning) effective.warning = warning
  }

  const view = { dshCurrent: target, preference: null, effective }
  return { env, view, options: [] }
}
