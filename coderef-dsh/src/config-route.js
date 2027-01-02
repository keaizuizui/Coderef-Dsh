/**
 * 左侧配置页的 Host HTTP 接缝：
 *   GET  /plugin/coderef/config —— 读当前生效的策略开关 + `llm`（DSH 当前默认模型 / 偏好 /
 *                                  生效回显 / 可选模型目录，永不 500、永不含凭据值）；
 *   POST /plugin/coderef/config —— 保存并立即生效（写入 <projectRoot>/.coderef/settings.json）；
 *                                  额外接受 `llmChoice`（null=跟随 DSH 默认，或 {provider,model}），
 *                                  写模型偏好文件，不进 settings.json。
 *
 * 采用与画布清单路由同一套接缝：webServer.register(exact, auth:'required')，
 * Client 同源 fetch。不接受路径参数，不接受未声明键；只由已登录的人侧页面触发。
 *
 * 纯 Node，不 import 任何 @deepseek-ai/*（L0-0005）。
 */
import { resolveRequestRoot } from './canvas/route.js'
import { createSessionRootResolver } from './canvas/session-root.js'
import { EDITABLE_KEYS, readSettings, writeSettings } from './config-store.js'
import { readLlmPreference, validateLlmChoice, writeLlmPreference } from './llm-model.js'
import { readService } from './skill/host.js'

export const CONFIG_ROUTE_PATH = '/plugin/coderef/config'
const MAX_BODY_BYTES = 8192

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  try {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value)
    res.end(text)
  } catch { /* 连接已断开 */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('配置请求过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 模型偏好读写适配器：默认直接用 llm-model 的磁盘实现，测试可注入临时文件版本。 */
function preferenceAdapterOf(llmPreference) {
  const read = typeof llmPreference?.read === 'function' ? llmPreference.read : () => readLlmPreference()
  const write = typeof llmPreference?.write === 'function' ? llmPreference.write : value => writeLlmPreference(value)
  return { read, write }
}

/** 只把已知字段透出去：provider/model/baseUrl/source/warning，绝不透传 key 类字段。 */
function sanitizeEffective(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {}
  for (const key of ['provider', 'model', 'baseUrl', 'source']) {
    const raw = value[key]
    out[key] = typeof raw === 'string' && raw.trim().length > 0 ? raw : null
  }
  if (typeof value.warning === 'string' && value.warning.length > 0) out.warning = value.warning
  return out
}

/**
 * 组装响应里的 `llm` 段（GET 与 POST 共用）。永不抛、永不 500：
 *   - 没注入 llmView（无宿主/旧接线）→ 只回偏好文件，其余 null / 空数组；
 *   - llmView 抛错 → 降级为同一默认形状并带 warning。
 */
async function snapshotLlm({ llmView, preferenceAdapter }) {
  let preference = null
  try {
    const raw = preferenceAdapter.read()
    preference = raw && typeof raw === 'object'
      && typeof raw.provider === 'string' && raw.provider.trim().length > 0
      && typeof raw.model === 'string' && raw.model.trim().length > 0
      ? { provider: raw.provider.trim(), model: raw.model.trim() }
      : null
  } catch {
    preference = null
  }
  if (typeof llmView !== 'function') {
    return { dshCurrent: null, preference, effective: null, options: [] }
  }
  try {
    const raw = await llmView()
    const view = raw && typeof raw === 'object'
      ? (raw.view && typeof raw.view === 'object' ? raw.view : raw)
      : {}
    const options = Array.isArray(view.options)
      ? view.options
      : (Array.isArray(raw?.options) ? raw.options : [])
    const current = view.dshCurrent && typeof view.dshCurrent === 'object'
      && typeof view.dshCurrent.provider === 'string' && typeof view.dshCurrent.model === 'string'
      && view.dshCurrent.provider.trim().length > 0 && view.dshCurrent.model.trim().length > 0
      ? { provider: view.dshCurrent.provider, model: view.dshCurrent.model }
      : null
    const preferenceValue = view.preference === undefined
      ? preference
      : (view.preference && typeof view.preference === 'object'
        && typeof view.preference.provider === 'string' && typeof view.preference.model === 'string'
        && view.preference.provider.trim().length > 0 && view.preference.model.trim().length > 0
        ? { provider: view.preference.provider, model: view.preference.model }
        : null)
    const out = {
      dshCurrent: current,
      preference: preferenceValue,
      effective: sanitizeEffective(view.effective),
      options,
    }
    const warning = typeof view.warning === 'string' && view.warning.length > 0
      ? view.warning
      : (typeof raw?.warning === 'string' && raw.warning.length > 0 ? raw.warning : '')
    if (warning) out.warning = warning
    return out
  } catch (error) {
    return {
      dshCurrent: null,
      preference,
      effective: null,
      options: [],
      warning: `读取宿主模型信息失败：${String(error?.message ?? error)}`,
    }
  }
}

/** 生成路由 handler；runtime 是 index.js 里的可变策略对象，POST 成功后原地更新。 */
export function createConfigRouteHandler({ projectRoot, sessionRoot = null, runtime = null, fs, llmView = null, llmPreference = null } = {}) {
  const preferenceAdapter = preferenceAdapterOf(llmPreference)
  return async function handle(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, { ok: false, error: `只支持 GET / POST，收到 ${method}` }, { Allow: 'GET, POST' })
      return
    }
    const resolved = resolveRequestRoot({ req, projectRoot, sessionRoot })
    const root = typeof resolved.root === 'string' && resolved.root.trim().length > 0 ? resolved.root : ''
    if (!root) {
      sendJson(res, 500, { ok: false, error: '项目根缺失，无法读写配置' })
      return
    }
    if (method === 'GET') {
      const current = readSettings(root, fs ? { fs } : undefined)
      const llm = await snapshotLlm({ llmView, preferenceAdapter })
      sendJson(res, 200, {
        ok: true,
        config: { confirm: current.confirm, auditAuto: current.auditAuto, hiddenStates: current.hiddenStates },
        source: current.source,
        warnings: current.warnings,
        editable: [...EDITABLE_KEYS],
        ...(resolved.source ? { rootSource: resolved.source } : {}),
        llm,
      })
      return
    }
    let patch
    try {
      const raw = await readBody(req)
      patch = JSON.parse(raw)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `配置请求无法解析：${String(error?.message ?? error)}` })
      return
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      sendJson(res, 400, { ok: false, error: '配置必须是对象' })
      return
    }
    // llmChoice 是唯一新增的合法键：不走 settings.json，而是写模型偏好文件；
    // 校验失败直接 400，什么都不落盘。
    let llmChoiceProvided = false
    let llmChoiceValue = null
    if (Object.prototype.hasOwnProperty.call(patch, 'llmChoice')) {
      llmChoiceProvided = true
      const checked = validateLlmChoice(patch.llmChoice)
      if (checked.ok !== true) {
        sendJson(res, 400, { ok: false, error: checked.error })
        return
      }
      llmChoiceValue = checked.value
    }
    const settingsPatch = { ...patch }
    delete settingsPatch.llmChoice
    let saved
    try {
      if (Object.keys(settingsPatch).length > 0) {
        saved = writeSettings(root, settingsPatch, fs ? { fs } : undefined)
        if (runtime && typeof runtime === 'object') {
          runtime.confirm = saved.confirm
          runtime.auditAuto = saved.auditAuto
        }
      } else {
        const current = readSettings(root, fs ? { fs } : undefined)
        saved = {
          confirm: current.confirm,
          auditAuto: current.auditAuto,
          hiddenStates: current.hiddenStates,
          source: current.source,
          warnings: current.warnings,
        }
      }
      if (llmChoiceProvided) await preferenceAdapter.write(llmChoiceValue)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
      return
    }
    const llm = await snapshotLlm({ llmView, preferenceAdapter })
    sendJson(res, 200, {
      ok: true,
      config: { confirm: saved.confirm, auditAuto: saved.auditAuto, hiddenStates: saved.hiddenStates },
      source: saved.source,
      warnings: saved.warnings,
      saved: true,
      ...(llmChoiceProvided ? { llmChoice: 'saved' } : {}),
      llm,
    })
  }
}

/** 在宿主注册配置路由；宿主没有 webServer（CLI/TUI）时如实返回 registered:false。 */
export function registerConfigRoute({ ctx, projectRoot, log, runtime, sessionRoot = undefined, fs, llmView = null, llmPreference = null } = {}) {
  const webServer = readService(ctx, 'webServer')
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
    return { registered: false, reason: '宿主没有 webServer（CLI/TUI 下没有左侧配置页）' }
  }
  const resolveRoot = sessionRoot !== undefined && sessionRoot !== null
    ? sessionRoot
    : createSessionRootResolver({ ctx, projectRoot })
  try {
    const dispose = webServer.register({
      kind: 'exact',
      path: CONFIG_ROUTE_PATH,
      auth: 'required',
      handler: createConfigRouteHandler({ projectRoot, sessionRoot: resolveRoot, runtime, fs, llmView, llmPreference }),
    })
    return typeof dispose === 'function' ? { registered: true, dispose } : { registered: true }
  } catch (error) {
    log?.warn?.(`coderef-dsh: 配置路由注册失败：${String(error?.message ?? error)}`)
    return { registered: false, reason: String(error?.message ?? error) }
  }
}
