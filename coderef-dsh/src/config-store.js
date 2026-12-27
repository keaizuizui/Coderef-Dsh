/**
 * CodeRef 配置存储（项目级，落 `<projectRoot>/.coderef/settings.json`）。
 *
 * 为什么单独存一份，而不是改 profile 的 cordis.patch.yml：
 *   - Client 配置页要能直接保存，profile patch 由包管理器持有，改它容易和
 *     pnpm-lock / 启用状态打架；
 *   - 和 .coderef/scorecard.json、.coderef/canvas/ 同一目录，切换工作区时配置
 *     跟着项目走，用户也能直接打开文件核对；
 *   - 字段白名单固定为两个策略键，不接受任意键，更不接受路径参数。
 *
 * 纯 Node，不 import 任何 @deepseek-ai/*（L0-0005）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeConfig, DEFAULTS } from './config.js'

export const SETTINGS_REL = '.coderef/settings.json'
export const EDITABLE_KEYS = Object.freeze(['confirm', 'auditAuto', 'hiddenStates'])
/** 与 coderef-ui/src/client/store.js 的 STATE_KEYS 一致。 */
export const STATE_KEYS = Object.freeze(['audit', 'report', 'governance', 'innovation'])

const CONFIRM_VALUES = new Set(['auto', 'review', 'strict', 'true', 'false'])
const AUDIT_VALUES = new Set(['auto', 'manual', 'true', 'false', 'on', 'off', 'always', 'never'])

function normalizeHidden(raw) {
  if (!Array.isArray(raw)) return []
  return STATE_KEYS.filter(key => raw.includes(key))
}

/** 计算配置文件绝对路径；projectRoot 为空时返回 null，绝不往 cwd 之外猜。 */
export function settingsPathOf(projectRoot) {
  if (typeof projectRoot !== 'string' || projectRoot.trim().length === 0) return null
  return join(projectRoot, SETTINGS_REL)
}

/** 读当前生效配置；文件不存在或坏 JSON 时退回 defaults，不抛异常。 */
export function readSettings(projectRoot, { fs } = {}) {
  const io = fs ?? { readFileSync, mkdirSync, renameSync, writeFileSync }
  const path = settingsPathOf(projectRoot)
  const result = { confirm: DEFAULTS.confirm, auditAuto: DEFAULTS.auditAuto, hiddenStates: [], source: 'default', warnings: [] }
  if (path === null) return result
  let text
  try {
    text = io.readFileSync(path, 'utf8')
  } catch {
    return result
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    result.warnings.push('配置文件不是合法 JSON，已按默认策略处理')
    return result
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    result.warnings.push('配置文件不是对象，已按默认策略处理')
    return result
  }
  const cfg = normalizeConfig(parsed)
  return { confirm: cfg.confirm, auditAuto: cfg.auditAuto, hiddenStates: normalizeHidden(parsed.hiddenStates), source: 'settings', warnings: cfg.warnings }
}

/**
 * 严格校验来自配置页的编辑值。
 * 与 normalizeConfig 的「配错回退默认」不同：页面保存要给出明确错误，不能静默改默认值。
 */
export function validateEditable(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '配置必须是对象' }
  }
  const unknown = Object.keys(patch).filter(k => !EDITABLE_KEYS.includes(k))
  if (unknown.length > 0) return { ok: false, error: `不接受未声明的配置键：${unknown.join(', ')}` }
  const errors = []
  let confirm = undefined
  let auditAuto = undefined
  let hiddenStates = undefined
  if (patch.hiddenStates !== undefined) {
    if (!Array.isArray(patch.hiddenStates) || patch.hiddenStates.some(k => !STATE_KEYS.includes(k))) {
      errors.push(`hiddenStates 只能是 ${STATE_KEYS.join(' / ')} 中的若干项`)
    } else {
      hiddenStates = normalizeHidden(patch.hiddenStates)
    }
  }
  if (patch.confirm !== undefined) {
    const v = typeof patch.confirm === 'boolean' ? String(patch.confirm) : String(patch.confirm ?? '').trim().toLowerCase()
    if (!CONFIRM_VALUES.has(v)) errors.push('confirm 只能是 auto / review / strict（或 true / false）')
    else confirm = v === 'true' ? 'review' : v === 'false' ? 'auto' : v
  }
  if (patch.auditAuto !== undefined) {
    const v = typeof patch.auditAuto === 'boolean' ? String(patch.auditAuto) : String(patch.auditAuto ?? '').trim().toLowerCase()
    if (!AUDIT_VALUES.has(v)) errors.push('auditAuto 只能是 auto / manual（或 true / false、on / off）')
    else auditAuto = ['auto', 'on', 'always', 'true'].includes(v) ? 'auto' : 'manual'
  }
  if (errors.length > 0) return { ok: false, error: errors.join('；') }
  return { ok: true, patch: {
    ...(confirm !== undefined ? { confirm } : {}),
    ...(auditAuto !== undefined ? { auditAuto } : {}),
    ...(hiddenStates !== undefined ? { hiddenStates } : {}),
  } }
}

/** 原子写入配置（只写白名单键，保留原有其它键不动）。 */
export function writeSettings(projectRoot, patch, { fs } = {}) {
  const io = fs ?? { readFileSync, mkdirSync, renameSync, writeFileSync }
  const path = settingsPathOf(projectRoot)
  if (path === null) throw new Error('缺少项目根，无法写入配置')
  const checked = validateEditable(patch)
  if (!checked.ok) throw new Error(checked.error)
  let existing = {}
  try {
    const parsed = JSON.parse(io.readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed
  } catch { /* 文件不存在或坏了：以空对象起手 */ }
  const next = { ...existing, ...checked.patch }
  io.mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  io.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  io.renameSync(tmp, path)
  const cfg = normalizeConfig(next)
  return { confirm: cfg.confirm, auditAuto: cfg.auditAuto, hiddenStates: normalizeHidden(next.hiddenStates), warnings: cfg.warnings, source: 'settings' }
}
