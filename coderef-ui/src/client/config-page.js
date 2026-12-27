/**
 * CodeRef 左侧配置页（四态显示开关 + 两个策略开关统一管理）。
 *
 * 为什么自己写页面而不是导出宿主 Config schema：
 *   - L0-0005 禁止 src/ import 任何 @deepseek-ai/*；
 *   - 宿主不会为普通 Config 自动生成表单，只有 .volatile() 字段才进设置页，
 *     而 .volatile() 会把配置变成引用对象，弄坏现有 normalizeConfig。
 *
 * 页面经 Host 的 /plugin/coderef/config 同源读写，保存后立即生效：
 *   - confirm / auditAuto 原地更新 Host 的 runtime；
 *   - hiddenStates 同步写进右侧栏 store 的全局默认，侧栏当场按新偏好显示。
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

function normalizeForm(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return {
    confirm: ['auto', 'review', 'strict'].includes(raw.confirm) ? raw.confirm : DEFAULTS.confirm,
    auditAuto: ['auto', 'manual'].includes(raw.auditAuto) ? raw.auditAuto : DEFAULTS.auditAuto,
    hiddenStates: STATE_KEYS.filter(key => Array.isArray(raw.hiddenStates) && raw.hiddenStates.includes(key)),
  }
}

/** 左侧导航图标（只用自己的类名）。 */
export function ConfigNavIcon() {
  return createElement('span', { className: 'coderef-config__icon', 'aria-hidden': 'true' }, '⚙')
}

/** 左侧「CodeRef 配置」主面板。 */
export function ConfigPage() {
  const [form, setForm] = useState(DEFAULTS)
  const [status, setStatus] = useState('正在读取当前配置…')
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    fetch(CONFIG_ROUTE, { credentials: 'same-origin' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}))
        if (!res.ok || body.ok !== true) throw new Error(body.error || `读取失败（HTTP ${res.status}）`)
        if (!alive) return
        setForm(normalizeForm(body.config))
        setStatus(body.source === 'settings' ? '已加载项目配置' : '当前使用默认配置')
        setError(false)
      })
      .catch((err) => {
        if (!alive) return
        setStatus(`读不到配置接口：${String(err?.message ?? err)}。请确认插件已启用。`)
        setError(true)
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
      const res = await fetch(CONFIG_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok !== true) throw new Error(body.error || `保存失败（HTTP ${res.status}）`)
      setForm(normalizeForm(body.config))
      // 同步右侧栏显示偏好：保存后当场按新勾选显示四态，不用刷新页面。
      setGlobalHidden(body.config.hiddenStates ?? [])
      setStatus('已保存（写入 .coderef/settings.json）：四态显示与审计策略立即生效；confirm 人闸挂载变更需重启宿主')
    } catch (err) {
      setStatus(`保存失败：${String(err?.message ?? err)}`)
      setError(true)
    } finally {
      setSaving(false)
    }
  }

  return createElement('div', { className: 'coderef-config' },
    createElement('h2', { className: 'coderef-config__title' }, 'CodeRef 配置'),
    createElement('p', { className: 'coderef-config__desc' },
      '一次管理确认策略、自动审计与右侧「项目审计官」的四态显示。保存后写入当前项目的 .coderef/settings.json：四态显示与自动审计立即生效；confirm 人闸的挂载变更需重启宿主后生效。'),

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
        disabled: saving || error,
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
