/**
 * CodeRef 左侧配置页（四态显示开关 + 两个策略开关统一管理 + LLM 只读展示）。
 *
 * 为什么自己写页面而不是导出宿主 Config schema：
 *   - L0-0005 禁止 src/ import 任何 @deepseek-ai/*；
 *   - 宿主不会为普通 Config 自动生成表单，只有 .volatile() 字段才进设置页，
 *     而 .volatile() 会把配置变成引用对象，弄坏现有 normalizeConfig。
 *
 * 页面经 Host 的 /plugin/coderef/config 同源读写，保存后立即生效：
 *   - confirm / auditAuto 原地更新 Host 的 runtime；
 *   - hiddenStates 同步写进右侧栏 store 的全局默认，侧栏当场按新偏好显示；
 *   - LLM 模型不再由 CodeRef 保存偏好：改由 DSH 的「辅助模型」设置决定（用户自己选），
 *     本页只读展示当前生效模型与来源，并给出修改指引；POST 只带 confirm / auditAuto / hiddenStates。
 *
 * LLM 区的数据形状（GET 响应的 llm 字段，后端未升级时可能整体缺失）：
 *   { dshCurrent, preference, effective, options }，其中 effective.source 只有两种：
 *   'auxiliary'（成功来自 DSH 辅助模型）或 'env-fallback'（未覆盖，内核沿用原环境变量）。
 *
 * 只用 harness-api.js 二次导出的宿主能力，不出现上游包名字面量。
 */
import { createElement, useEffect, useState, slots } from '../harness-api.js'
import { setGlobalHidden } from './store.js'

export const CONFIG_PANEL_ID = 'coderef-config'
export const CONFIG_ROUTE = '/plugin/coderef/config'
export const STATE_KEYS = Object.freeze(['audit', 'report', 'governance', 'innovation'])
export const STATE_LABELS = Object.freeze({
  audit: '常驻审计',
  report: '人话报告',
  governance: '屎山治理',
  innovation: '创新传播',
})

/** GET 响应里没有 llm 字段（后端未升级）时的兜底文案。 */
export const LLM_MISSING_TEXT = '未读取到模型信息'
/** llm.effective.source → 中文来源文案。 */
export const LLM_SOURCE_LABELS = Object.freeze({
  auxiliary: 'DSH 辅助模型（coderef 任务）',
  'env-fallback': '回退到环境变量（DSH 辅助模型未生效）',
})
/** LLM 区说明/指引文案：模型归 DSH 辅助模型设置管，CodeRef 不再保存自己的偏好。 */
export const LLM_HINT = '模型由 DSH 的辅助模型设置决定：到 DSH 的『设置 → 模型』修改『默认辅助模型』；或在本插件的设置页签里，为 CodeRef 任务单独选模型（默认跟随默认辅助模型）。CodeRef 不保存自己的模型偏好。'

export const CONFIG_CSS = `
.coderef-config{padding:20px 24px;font-size:13px;line-height:1.6;color:inherit;display:flex;flex-direction:column;gap:16px;max-width:720px;min-height:0;overflow-y:auto}
.coderef-config__title{font-size:18px;font-weight:600;margin:0}
.coderef-config__desc{font-size:12px;opacity:.65;margin:0}
.coderef-config__group{border:1px solid rgba(128,128,128,.24);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.coderef-config__group-title{font-size:13px;font-weight:600;margin:0}
.coderef-config__row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.coderef-config__label{font-size:12.5px;flex:0 0 110px}
.coderef-config__select{padding:5px 8px;border-radius:6px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;font:inherit;font-size:12.5px}
.coderef-config__hint{font-size:11px;opacity:.55;margin:0}
.coderef-config__value{font-size:12.5px;word-break:break-all}
.coderef-config__warn{font-size:11.5px;margin:0;color:#b45309}
.coderef-config__check{display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer}
.coderef-config__actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.coderef-config__save{padding:6px 16px;border-radius:6px;border:1px solid rgba(128,128,128,.6);background:transparent;color:inherit;font:inherit;font-size:12.5px;cursor:pointer}
.coderef-config__save:hover{border-color:rgba(128,128,128,.9)}
.coderef-config__save:disabled{opacity:.45;cursor:default}
.coderef-config__status{font-size:12px;opacity:.75}
.coderef-config__status.is-error{color:#c0392b;opacity:1}
.coderef-config__icon{font-size:14px;font-weight:600;opacity:.8}
`

function ensureConfigStyle() {
  if (typeof document === 'undefined') return
  if (document.getElementById('coderef-config-style') !== null) return
  const style = document.createElement('style')
  style.id = 'coderef-config-style'
  style.textContent = CONFIG_CSS
  document.head.appendChild(style)
}

const DEFAULTS = { confirm: 'auto', auditAuto: 'auto', hiddenStates: [] }
const EMPTY_LLM = Object.freeze({ present: false, dshCurrent: null, preference: null, effective: null, options: [] })

/** effective.source → 中文来源文案；未知来源原样展示，空值给「来源未知」。 */
export function llmSourceLabel(source) {
  if (typeof source !== 'string' || source === '') return '来源未知'
  return LLM_SOURCE_LABELS[source] ?? source
}

function normalizeEndpoint(value, extra = false) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  if (value.provider === '' || value.model === '') return null
  const endpoint = { provider: value.provider, model: value.model }
  if (extra) {
    endpoint.baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl : ''
    endpoint.source = typeof value.source === 'string' ? value.source : ''
    endpoint.warning = typeof value.warning === 'string' ? value.warning : ''
  }
  return endpoint
}

/** 归一 GET/POST 响应里的 llm 字段；缺失或形状不对时给出 present:false，调用方据此优雅降级。 */
export function normalizeLlmInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_LLM, options: [] }
  const options = []
  if (Array.isArray(raw.options)) {
    for (const item of raw.options) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.provider !== 'string' || typeof item.model !== 'string') continue
      if (item.provider === '' || item.model === '') continue
      options.push({
        provider: item.provider,
        providerName: typeof item.providerName === 'string' && item.providerName ? item.providerName : item.provider,
        model: item.model,
        name: typeof item.name === 'string' ? item.name : '',
        supported: item.supported !== false,
      })
    }
  }
  return {
    present: true,
    dshCurrent: normalizeEndpoint(raw.dshCurrent),
    preference: normalizeEndpoint(raw.preference),
    effective: normalizeEndpoint(raw.effective, true),
    options,
  }
}

export function normalizeForm(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return {
    confirm: ['auto', 'review', 'strict'].includes(raw.confirm) ? raw.confirm : DEFAULTS.confirm,
    auditAuto: ['auto', 'manual'].includes(raw.auditAuto) ? raw.auditAuto : DEFAULTS.auditAuto,
    hiddenStates: STATE_KEYS.filter(key => Array.isArray(raw.hiddenStates) && raw.hiddenStates.includes(key)),
  }
}

/** GET/POST 响应里取 llm（兼容后端放在顶层或 config 里两种形状）。 */
function pickLlm(body) {
  if (!body || typeof body !== 'object') return undefined
  if (body.llm !== undefined) return body.llm
  if (body.config && typeof body.config === 'object' && body.config.llm !== undefined) return body.config.llm
  return undefined
}

/** 左侧导航图标（只用自己的类名）。 */
export function ConfigNavIcon() {
  return createElement('span', { className: 'coderef-config__icon', 'aria-hidden': 'true' }, '⚙')
}

/** 左侧「CodeRef 配置」主面板。 */
export function ConfigPage() {
  const [form, setForm] = useState(DEFAULTS)
  const [llm, setLlm] = useState(EMPTY_LLM)
  const [status, setStatus] = useState('正在读取当前配置…')
  const [error, setError] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    fetch(CONFIG_ROUTE, { credentials: 'same-origin' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}))
        if (!res.ok || body.ok !== true) throw new Error(body.error || `读取失败（HTTP ${res.status}）`)
        if (!alive) return
        setLlm(normalizeLlmInfo(pickLlm(body)))
        setForm(normalizeForm(body.config))
        setStatus(body.source === 'settings' ? '已加载项目配置' : '当前使用默认配置')
        setError(false)
        setLoadError(false)
      })
      .catch((err) => {
        if (!alive) return
        setStatus(`读不到配置接口：${String(err?.message ?? err)}。请确认插件已启用。`)
        setError(true)
        setLoadError(true)
      })
    return () => { alive = false }
  }, [])

  const toggleState = (key, visible) => {
    setForm(prev => {
      const hidden = visible
        ? prev.hiddenStates.filter(k => k !== key)
        : STATE_KEYS.filter(k => prev.hiddenStates.includes(k) || k === key)
      return { ...prev, hiddenStates: hidden }
    })
  }

  const save = async () => {
    setSaving(true)
    setStatus('正在保存…')
    setError(false)
    try {
      // 6.7.11 起 POST 只带这三个字段：旧的本地模型偏好字段已退场，带过去会被后端当未知键 400。
      const payload = {
        confirm: form.confirm,
        auditAuto: form.auditAuto,
        hiddenStates: form.hiddenStates,
      }
      const res = await fetch(CONFIG_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok !== true) throw new Error(body.error || `保存失败（HTTP ${res.status}）`)
      // 保存成功后顺手刷新 LLM 只读展示（后端可能在响应里回显最新 llm）。
      const echoed = pickLlm(body)
      if (echoed !== undefined) setLlm(normalizeLlmInfo(echoed))
      setForm(normalizeForm(body.config))
      // 同步右侧栏显示偏好：保存后当场按新勾选显示四态，不用刷新页面。
      setGlobalHidden(body.config?.hiddenStates ?? [])
      setStatus('已保存（写入 .coderef/settings.json）：四态显示与审计策略立即生效；confirm 人闸挂载变更需重启宿主')
    } catch (err) {
      setStatus(`保存失败：${String(err?.message ?? err)}`)
      setError(true)
    } finally {
      setSaving(false)
    }
  }

  const llmRows = llm.present
    ? [
        createElement('div', { className: 'coderef-config__row', key: 'llm-effective' },
          createElement('span', { className: 'coderef-config__label' }, 'CodeRef 使用的模型：'),
          createElement('span', { className: 'coderef-config__value' },
            llm.effective ? `${llm.effective.provider} / ${llm.effective.model}` : '未读取到')),
        ...(llm.effective?.warning
          ? [createElement('p', { className: 'coderef-config__warn', key: 'llm-warn' }, `提示：${llm.effective.warning}`)]
          : []),
        createElement('div', { className: 'coderef-config__row', key: 'llm-source' },
          createElement('span', { className: 'coderef-config__label' }, '来源：'),
          createElement('span', { className: 'coderef-config__value' },
            llm.effective ? llmSourceLabel(llm.effective.source) : '未读取到')),
        createElement('p', { className: 'coderef-config__hint', key: 'llm-hint' }, LLM_HINT),
      ]
    : [createElement('p', { className: 'coderef-config__hint', key: 'llm-missing' }, LLM_MISSING_TEXT)]

  return createElement('div', { className: 'coderef-config' },
    createElement('h2', { className: 'coderef-config__title' }, 'CodeRef 配置'),
    createElement('p', { className: 'coderef-config__desc' },
      '一次管理确认策略、自动审计与右侧「项目审计官」的四态显示。LLM 模型由 DSH 的辅助模型设置决定，本页只展示当前生效值。保存后写入当前项目的 .coderef/settings.json：四态显示与自动审计立即生效；confirm 人闸的挂载变更需重启宿主后生效。'),

    createElement('div', { className: 'coderef-config__group' },
      createElement('h3', { className: 'coderef-config__group-title' }, '治理策略'),
      createElement('div', { className: 'coderef-config__row' },
        createElement('label', { className: 'coderef-config__label', for: 'coderef-confirm' }, '确认策略'),
        createElement('select', {
          id: 'coderef-confirm',
          className: 'coderef-config__select',
          value: form.confirm,
          onChange: (e) => setForm(prev => ({ ...prev, confirm: e.target.value })),
        },
        createElement('option', { value: 'auto' }, 'auto — 自动推进，不用问人'),
        createElement('option', { value: 'review' }, 'review — 要人点头'),
        createElement('option', { value: 'strict' }, 'strict — 要人点头且禁止 AI 代签')),
        createElement('p', { className: 'coderef-config__hint' }, '控制治理确认是否需要人签字；strict 下未配角色映射会直接拒绝推进。')),
      createElement('div', { className: 'coderef-config__row' },
        createElement('label', { className: 'coderef-config__label', for: 'coderef-audit' }, '自动审计'),
        createElement('select', {
          id: 'coderef-audit',
          className: 'coderef-config__select',
          value: form.auditAuto,
          onChange: (e) => setForm(prev => ({ ...prev, auditAuto: e.target.value })),
        },
        createElement('option', { value: 'auto' }, 'auto — 检测到代码变化就增量扫描'),
        createElement('option', { value: 'manual' }, 'manual — 只在调用工具时扫描')),
        createElement('p', { className: 'coderef-config__hint' }, '纯静态检查，不消耗模型额度；manual 下后台不主动读盘。'))),

    createElement('div', { className: 'coderef-config__group' },
      createElement('h3', { className: 'coderef-config__group-title' }, 'LLM 模型'),
      ...llmRows),

    createElement('div', { className: 'coderef-config__group' },
      createElement('h3', { className: 'coderef-config__group-title' }, '右侧「项目审计官」四态显示'),
      ...STATE_KEYS.map(key => createElement('label', { className: 'coderef-config__check', key },
        createElement('input', {
          type: 'checkbox',
          checked: !form.hiddenStates.includes(key),
          onChange: (e) => toggleState(key, e.target.checked),
        }),
        STATE_LABELS[key])),
      createElement('p', { className: 'coderef-config__hint' }, '只控制看不看，数据照常计算；取消勾选不会删掉任何结论。')),

    createElement('div', { className: 'coderef-config__actions' },
      createElement('button', {
        type: 'button',
        className: 'coderef-config__save',
        disabled: saving || loadError,
        onClick: save,
      }, saving ? '保存中…' : '保存配置'),
      createElement('span', { className: error ? 'coderef-config__status is-error' : 'coderef-config__status' }, status)))
}

/** 注册左侧导航项与对应主面板。 */
export function registerConfigPage(ctx) {
  ensureConfigStyle()
  slots.inject(ctx, 'sidebar.panellist', () => slots.register(ctx, {
    name: 'sidebar.panellist',
    id: CONFIG_PANEL_ID,
    order: 60,
    label: () => 'CodeRef 配置',
  }, ConfigNavIcon), 'coderef-ui.config.nav')
  slots.inject(ctx, 'main', () => slots.register(ctx, {
    name: 'main',
    key: CONFIG_PANEL_ID,
    inject: () => ({}),
  }, ConfigPage), 'coderef-ui.config.page')
}
