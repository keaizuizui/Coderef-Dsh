/**
 * CodeRef 的 LLM 模型「跟随 DSH 当前默认模型」：
 *
 *   - 用户偏好落 `~/.coderef/dsh-llm.json`（`{ provider, model }`），为空/不存在 = 跟随 DSH 默认；
 *   - DSH 默认取自 `agentDefaultModel.currentSelection()`；
 *   - 只有当目标 provider 在 `LLM_SUPPORTED_PROVIDERS` 里、且能从宿主
 *     `credentials.resolve(apiKeyRef)` 解析出非空凭据时，才给内核 spawn 注入
 *     `CODEREF_MODEL / CODEREF_PROVIDER / CODEREF_BASE_URL / CODEREF_API_KEY`；
 *   - 其它情况一律不覆盖（`env: null`），内核走自己的 env / 配置文件 / 默认，绝不抛。
 *
 * 安全边界：凭据值只出现在内存 env 里，**不写盘、不打印、不进 view / HTTP 响应**。
 * 纯 Node，不 import 任何 @deepseek-ai/*（L0-0005）；读写文件只在函数调用时发生，
 * 模块顶层没有 I/O。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readService } from './skill/host.js'

/**
 * 宿主通道白名单：只有这里列出的 provider 才允许被翻译成内核 env。
 * 其它 DSH provider（官方 deepseek 等）一律 unsupported，不覆盖内核原有配置。
 */
export const LLM_SUPPORTED_PROVIDERS = Object.freeze({
  'opencode-go': Object.freeze({
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKeyRef: 'OPENCODE_GO_API_KEY',
    label: 'opencode-go（OpenAI 兼容）',
  }),
})

function isSupportedProvider(provider) {
  return typeof provider === 'string' && Object.prototype.hasOwnProperty.call(LLM_SUPPORTED_PROVIDERS, provider)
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

/** 模型偏好文件路径（可用 home 覆盖，便于测试）。 */
export function llmPreferencePath(home = homedir()) {
  return join(home, '.coderef', 'dsh-llm.json')
}

/** 读偏好：文件不存在 / 坏 JSON / 缺字段 → null（= 跟随 DSH 默认），从不抛。 */
export function readLlmPreference(file = llmPreferencePath()) {
  if (typeof file !== 'string' || file.trim().length === 0) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  return normalizeTarget(parsed)
}

/**
 * 校验配置页提交的 `llmChoice`：`null`（跟随 DSH 默认）或 `{ provider, model }`（非空串）。
 * @returns {{ ok: true, value: { provider: string, model: string } | null } | { ok: false, error: string }}
 */
export function validateLlmChoice(value) {
  if (value === null) return { ok: true, value: null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'llmChoice 只能是 null（跟随 DSH 默认模型）或 { provider, model } 对象' }
  }
  const unknown = Object.keys(value).filter(key => key !== 'provider' && key !== 'model')
  if (unknown.length > 0) return { ok: false, error: `llmChoice 不接受未声明的键：${unknown.join(', ')}` }
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider.length === 0) return { ok: false, error: 'llmChoice.provider 必须是非空字符串' }
  if (model.length === 0) return { ok: false, error: 'llmChoice.model 必须是非空字符串' }
  return { ok: true, value: { provider, model } }
}

/**
 * 写偏好：`null` → 删除偏好文件（跟随 DSH 默认）；`{ provider, model }` → 校验后原子写入。
 * 非法入参抛清晰 Error（config-route 先 validateLlmChoice，再兜底 catch）。
 * @returns {{ ok: true, preference: { provider: string, model: string } | null }}
 */
export function writeLlmPreference(pref, file = llmPreferencePath()) {
  if (typeof file !== 'string' || file.trim().length === 0) throw new Error('模型偏好文件路径缺失')
  if (pref === null) {
    try {
      rmSync(file, { force: true })
    } catch (error) {
      throw new Error(`清除模型偏好失败：${errorText(error)}`)
    }
    return { ok: true, preference: null }
  }
  const checked = validateLlmChoice(pref)
  if (checked.ok !== true) throw new Error(checked.error)
  const record = {
    provider: checked.value.provider,
    model: checked.value.model,
    updatedAt: new Date().toISOString(),
  }
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    throw new Error(`写入模型偏好失败：${errorText(error)}`)
  }
  return { ok: true, preference: { provider: record.provider, model: record.model } }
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
 * 收集宿主模型目录为下拉选项。读不到/出错不抛：尽量给 warning。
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
 * 纯函数：决定目标模型能不能被插件侧翻译成内核 env。
 *   pref 非空优先；pref 为 null 跟随 dshCurrent；两者皆空 → none；
 *   目标 provider 不在白名单 → unsupported（不回退到 dshCurrent：用户/宿主明确选了它）。
 * @param {{ pref?: any, dshCurrent?: any }} [input]
 */
export function resolveLlmPlan({ pref, dshCurrent } = {}) {
  const preference = normalizeTarget(pref)
  const current = normalizeTarget(dshCurrent)
  const target = preference ?? current
  if (!target) return { kind: 'none' }
  if (!isSupportedProvider(target.provider)) {
    return {
      kind: 'unsupported',
      target,
      warning: `provider "${target.provider}" 暂不支持由 CodeRef 插件侧接管（仅支持 ${Object.keys(LLM_SUPPORTED_PROVIDERS).join(' / ')}），未覆盖内核 LLM 配置`,
    }
  }
  return { kind: 'ok', target, spec: LLM_SUPPORTED_PROVIDERS[target.provider] }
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
 * 异步综合：读 DSH 当前默认模型 + 偏好 → plan → 宿主凭据 → env 与页面视图。
 * 任何宿主服务缺失/抛错都无害退化（env: null，不抛）。
 * 返回的 `view` 与 `options` 不含任何凭据值。
 *
 * @param {{ ctx?: any, pref?: any }} [input] pref 省略时读偏好文件；null 显式表示跟随 DSH 默认
 */
export async function resolveLlmForHost({ ctx, pref } = {}) {
  const preference = pref === undefined ? readLlmPreference() : normalizeTarget(pref)

  let dshCurrent = null
  try {
    const defaults = readService(ctx, 'agentDefaultModel')
    if (defaults && typeof defaults.currentSelection === 'function') {
      dshCurrent = normalizeTarget(await defaults.currentSelection())
    }
  } catch {
    dshCurrent = null
  }

  let options = []
  let optionsWarning = ''
  try {
    const collected = await collectLlmOptions({ ctx })
    options = Array.isArray(collected?.options) ? collected.options : []
    if (typeof collected?.warning === 'string' && collected.warning.length > 0) optionsWarning = collected.warning
  } catch {
    options = []
  }

  const plan = resolveLlmPlan({ pref: preference, dshCurrent })

  let credentialValue = ''
  let credentialWarning = ''
  if (plan.kind === 'ok') {
    try {
      const credentials = readService(ctx, 'credentials')
      if (credentials && typeof credentials.resolve === 'function') {
        credentialValue = extractCredentialValue(await credentials.resolve(plan.spec.apiKeyRef))
      }
    } catch {
      credentialValue = ''
    }
    if (credentialValue.length === 0) {
      credentialWarning = `未在宿主 credentials 中解析到凭据 ${plan.spec.apiKeyRef}，模型覆盖未生效`
    }
  }

  const built = plan.kind === 'ok' ? buildLlmEnv({ plan, credentialValue }) : null
  const env = built?.env ?? null

  let effective
  if (env !== null && plan.kind === 'ok') {
    effective = {
      provider: plan.target.provider,
      model: plan.target.model,
      baseUrl: plan.spec.baseUrl,
      source: preference !== null ? 'preference' : 'dsh-default',
    }
  } else {
    effective = envFallbackEffective()
    const warning = plan.kind === 'unsupported' ? plan.warning : (plan.kind === 'ok' ? credentialWarning : '')
    if (warning) effective.warning = warning
  }

  const view = { dshCurrent, preference, effective }
  return {
    env,
    view,
    options,
    ...(optionsWarning ? { warning: optionsWarning } : {}),
  }
}
