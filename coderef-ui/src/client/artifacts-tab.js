/**
 * 侧栏「成果」页签：把项目里真实存在的产物列出来。
 *
 * 背景：CodeRef 会产出不少有价值的东西（人话报告、审计 findings、Wiki、画布、
 * 知识图谱/架构、操作记忆/梦、意图规则、治理台账），但它们散落在 `.coderef/`、
 * `docs/wiki/` 与工具卡里，用户看不见。这里做成一个常驻入口。
 *
 * 数据来源：Host 的只读路由 `GET /plugin/coderef/artifacts?session=<id>`。
 * 纪律（与 canvas-list.js 一致）：
 *   - 界面绝不自己编造产物、数量或路径，只展示接口真实返回的内容；
 *   - 接口读不到 / 返回 ok:false / 网络失败 → 说「读不到成果清单（不是没有成果）」；
 *   - 未生成（missing）的卡片照样展示标题、状态与 action，让用户知道去哪生成；
 *   - 页面底部固定一段「边界说明」（会做 / 不会做 / 数据在哪 / 需要你确认），
 *     口径徽章与图例借鉴 spidermap 的边界透明做法。
 *
 * 打开/提问/切页签复用宿主注入的回调：openFile / askAssistant / onSwitchTab；
 * 没有对应回调时按钮降级为不可点的文本（不画点了没反应的假按钮）。
 */
import { h, formatWhen } from './cards.js'
// 业务源码不出现上游包名字面量：hooks 一律经 harness-api 二次导出。
import { useEffect, useRef, useState } from '../harness-api.js'

/** Host 注册的成果清单路由（与 coderef-dsh 的成果路由保持一致）。 */
export const ARTIFACTS_ROUTE = '/plugin/coderef/artifacts'

/** 兜底轮询：宿主不支持 SSE 或断线时，30 秒仍会重读一次（页面/页签隐藏时不轮询）。 */
const POLL_MS = 30_000

/** 页面是否不可见（切到后台标签页/最小化）：不可见时不发请求、不更新状态。 */
function pageHidden() {
  if (typeof document === 'undefined') return false
  return document.hidden === true || document.visibilityState === 'hidden'
}

/** 比较两份状态的关键数据（忽略每次都变的清单时间 generatedAt）；相同则不触发重渲染。 */
function stateSignature(value) {
  try {
    return JSON.stringify(value, (key, val) => (key === 'generatedAt' ? undefined : val))
  } catch {
    return ''
  }
}

/** 把会话 id 拼进请求：Host 按它解析当前工作区，解析不到再退回配置根。 */
function withSession(path, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  return id.length === 0 ? path : `${path}?session=${encodeURIComponent(id)}`
}

const COPY = {
  'artifacts.title': '项目成果',
  'artifacts.refresh': '刷新',
  'artifacts.retry': '重试',
  'artifacts.loading': '正在读成果清单…',
  'artifacts.summaryReady': '已生成 {count} 类',
  'artifacts.summaryPartial': '部分可用 {count} 类',
  'artifacts.summaryDraft': '草稿 {count} 类',
  'artifacts.summaryMissing': '未生成 {count} 类',
  'artifacts.hint': '未生成 ≠ 没有问题；这里只列真实存在的产物。',
  'artifacts.empty': '接口返回的成果清单是空的：这里没有可列的产物。',
  'artifacts.emptyHint': '清单为空只说明还没有读到任何产物；未生成 ≠ 没有问题。',
  'artifacts.unreadable': '读不到成果清单（不是没有成果）：{reason}',
  'artifacts.missing': '读不到成果清单（不是没有成果）：当前宿主没有提供成果清单接口。',
  'artifacts.sourceSession': '来源：当前会话工作区',
  'artifacts.sourceConfig': '来源：插件配置根（会话未解析）',
  'artifacts.generatedAt': '清单时间：{at}',
  'artifacts.updatedAt': '更新时间：{at}',
  'artifacts.noTime': '还没有时间',
  'artifacts.provGenerator': '生成方：{name}',
  'artifacts.provFingerprint': '来源指纹：{file} · {fp}',
  'artifacts.provStaleTrue': '是否过期：可能已过期（{note}）',
  'artifacts.provStaleFalse': '是否过期：未过期',
  'artifacts.provStaleUnknown': '是否过期：未知（{note}）',
  'artifacts.statusReady': '已生成',
  'artifacts.statusPartial': '部分可用',
  'artifacts.statusDraft': '草稿·待确认',
  'artifacts.statusMissing': '未生成',
  'artifacts.statusUnknown': '状态未标明',
  'artifacts.sourceDeterministic': '确定性扫描',
  'artifacts.sourceModel': '模型合成·未核实',
  'artifacts.sourceHuman': '人写规则',
  'artifacts.sourceInjected': '系统注入',
  'artifacts.sourceUnknown': '口径未标明',
  'artifacts.coverageFull': '已覆盖',
  'artifacts.coveragePartial': '部分覆盖',
  'artifacts.coverageNone': '未覆盖',
  'artifacts.open': '打开',
  'artifacts.openFailed': '打开失败：',
  'artifacts.askFailed': '没能发出去，可能会话没连上。',
  'artifacts.actionUnavailable': '当前宿主没有对应回调，这里先不可点',
  'artifacts.legend': '口径：确定性扫描 / 模型合成·未核实 / 人写规则 / 系统注入 ｜ 状态：已生成 / 部分可用 / 草稿·待确认 / 未生成 ｜ 覆盖：已覆盖 / 部分覆盖 / 未覆盖',
  'artifacts.boundaryTitle': '边界说明',
  'artifacts.boundaryCan': '会做',
  'artifacts.boundaryCanText': '本地静态审计、只读观察，生成报告 / 画布 / Wiki；结论可复查。',
  'artifacts.boundaryCannot': '不会做',
  'artifacts.boundaryCannotText': '不改你的业务源码，不联网上传，不读取项目凭据（API key 等）。',
  'artifacts.boundaryWhere': '数据在哪',
  'artifacts.boundaryWhereText': '.coderef/ 与 docs/wiki/，只保存在本机。',
  'artifacts.boundaryConfirm': '需要你确认',
  'artifacts.boundaryConfirmText': '治理写回、草案定稿、删除/重构类操作走确认门，AI 不能代签。',
}

const makeT = (rawT) => (key, values) => {
  const fromPlatform = typeof rawT === 'function' ? rawT(key, values) : key
  const text = fromPlatform === undefined || fromPlatform === null || fromPlatform === key
    ? COPY[key] ?? key
    : String(fromPlatform)
  if (values === undefined || typeof values !== 'object') return text
  return text.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
  ))
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/** 状态 → 文案 key + 色调（样式钩子）。未知状态不冒充「未生成」。 */
const STATUS_INFO = {
  ready: { label: 'artifacts.statusReady', tone: 'ok' },
  partial: { label: 'artifacts.statusPartial', tone: 'warn' },
  draft: { label: 'artifacts.statusDraft', tone: 'info' },
  missing: { label: 'artifacts.statusMissing', tone: 'muted' },
}
const UNKNOWN_STATUS = { label: 'artifacts.statusUnknown', tone: 'muted' }

/** 口径（来源）→ 文案 key + 色调。 */
const SOURCE_INFO = {
  deterministic: { label: 'artifacts.sourceDeterministic', tone: 'ok' },
  model: { label: 'artifacts.sourceModel', tone: 'warn' },
  human: { label: 'artifacts.sourceHuman', tone: 'info' },
  injected: { label: 'artifacts.sourceInjected', tone: 'muted' },
}

/** 覆盖 → 文案 key + 色调；缺省（空串）不画徽章。 */
const COVERAGE_INFO = {
  full: { label: 'artifacts.coverageFull', tone: 'ok' },
  partial: { label: 'artifacts.coveragePartial', tone: 'warn' },
  none: { label: 'artifacts.coverageNone', tone: 'muted' },
}

const scalarText = (value) => {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function normalizeMeta(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const label = scalarText(item.label)
    const value = scalarText(item.value)
    if (label.length === 0 && value.length === 0) continue
    out.push({ label, value })
  }
  return out
}

function normalizeItems(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const label = scalarText(item.label)
    const value = scalarText(item.value)
    if (label.length === 0 && value.length === 0) continue
    out.push({
      label,
      value,
      path: nonEmpty(item.path) ? item.path.trim() : '',
      status: nonEmpty(item.status) ? item.status.trim() : '',
    })
  }
  return out
}

function normalizeActions(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!isObject(item)) continue
    if (!nonEmpty(item.label)) continue
    const label = item.label.trim()
    if (item.type === 'open' && nonEmpty(item.path)) {
      out.push({ label, type: 'open', path: item.path.trim() })
    } else if (item.type === 'ask' && nonEmpty(item.prompt)) {
      out.push({ label, type: 'ask', prompt: item.prompt })
    } else if (item.type === 'tab' && nonEmpty(item.target)) {
      out.push({ label, type: 'tab', target: item.target.trim() })
    }
  }
  return out
}

/**
 * 规范化成果血统（provenance，6.6.39 / 后端 `collect.js` 给出）：
 *   - generator / generatedAt / files[{path,fingerprint}] / stale('true'|'false'|'unknown') / note；
 *   - 缺失或不合法 → null（界面不画血统块，也不编造）；未知的 stale 不往好里猜成「未过期」。
 * @param {unknown} raw
 */
export function normalizeProvenance(raw) {
  if (!isObject(raw)) return null
  const generator = nonEmpty(raw.generator) ? raw.generator.trim() : ''
  const generatedAt = typeof raw.generatedAt === 'number' && Number.isFinite(raw.generatedAt) && raw.generatedAt > 0
    ? raw.generatedAt
    : null
  const stale = raw.stale === true ? 'true' : raw.stale === false ? 'false' : 'unknown'
  const note = nonEmpty(raw.note) ? raw.note.trim() : ''
  const files = []
  if (Array.isArray(raw.files)) {
    for (const item of raw.files) {
      if (!isObject(item) || files.length >= 3) continue
      const path = nonEmpty(item.path) ? item.path.trim() : ''
      if (path.length === 0) continue
      const fingerprint = nonEmpty(item.fingerprint) ? item.fingerprint.trim() : ''
      files.push({ path, fingerprint })
    }
  }
  if (generator.length === 0 && files.length === 0) return null
  return { generator, generatedAt, files, stale, note }
}

/**
 * 规范化成果清单：只保留真实条目，保持接口返回顺序（不重排、不补条目）。
 * 缺 id/title 的对象丢弃；状态/口径不在白名单里就标「未标明」，不往好里猜。
 * @param {unknown} raw
 */
export function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const id = scalarText(item.id)
    const title = scalarText(item.title)
    if (id.length === 0 && title.length === 0) continue
    const status = Object.prototype.hasOwnProperty.call(STATUS_INFO, item.status) ? item.status : 'unknown'
    const source = Object.prototype.hasOwnProperty.call(SOURCE_INFO, item.source) ? item.source : 'unknown'
    const coverage = Object.prototype.hasOwnProperty.call(COVERAGE_INFO, item.coverage) ? item.coverage : ''
    const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) && item.updatedAt > 0
      ? item.updatedAt
      : null
    out.push({
      id: id.length > 0 ? id : title,
      title: title.length > 0 ? title : id,
      summary: typeof item.summary === 'string' ? item.summary.trim() : '',
      status,
      source,
      coverage,
      updatedAt,
      path: nonEmpty(item.path) ? item.path.trim() : '',
      relativePath: nonEmpty(item.relativePath) ? item.relativePath.trim() : '',
      meta: normalizeMeta(item.meta),
      items: normalizeItems(item.items),
      actions: normalizeActions(item.actions),
      provenance: normalizeProvenance(item.provenance),
    })
  }
  return out
}

/** 按真实条目数出来各类数量（只在接口没给 counts 时用，不凭空补数）。 */
export function countArtifacts(artifacts) {
  const counts = { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }
  const list = Array.isArray(artifacts) ? artifacts : []
  for (const item of list) {
    if (item?.status === 'ready' || item?.status === 'partial' || item?.status === 'draft' || item?.status === 'missing') {
      counts[item.status] += 1
    }
  }
  counts.total = list.length
  return counts
}

/** 优先用接口给的 counts；字段不齐就按真实条目现数（总数始终取真实条目数）。 */
function normalizeCounts(raw, artifacts) {
  const derived = countArtifacts(artifacts)
  if (!isObject(raw)) return derived
  const keys = ['ready', 'partial', 'draft', 'missing']
  const valid = keys.every(key => typeof raw[key] === 'number' && Number.isFinite(raw[key]) && raw[key] >= 0)
  if (!valid) return derived
  return {
    ready: raw.ready,
    partial: raw.partial,
    draft: raw.draft,
    missing: raw.missing,
    total: derived.total,
  }
}

/**
 * 读成果清单。
 *
 * @param {typeof fetch} [fetchImpl]
 * @param {string} [sessionId] 当前会话；Host 按它解析工作区
 * @returns {Promise<{ok: true, project: string, rootSource: string, rootReason: string, generatedAt: number, counts: any, artifacts: any[]}
 *   | {ok: false, missing?: boolean, reason: string}>}
 */
export async function fetchArtifacts(fetchImpl = globalThis.fetch, sessionId = '') {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: '当前环境不能发请求' }
  let response
  try {
    response = await fetchImpl(withSession(ARTIFACTS_ROUTE, sessionId), {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
  if (response?.status === 404) return { ok: false, missing: true, reason: '404' }
  if (!response || response.ok !== true) {
    const status = response?.status ?? '?'
    // Host 的失败响应（500/405）正文也是 `{ ok:false, error, artifacts:[] }`（与画布路由同约定）：
    // 能读出 error 就带上原文，读不出就只说 HTTP 状态，绝不编原因。
    let detail = ''
    try {
      if (typeof response?.json === 'function') {
        const body = await response.json()
        if (isObject(body) && nonEmpty(body.error)) detail = body.error.trim()
      }
    } catch { /* 正文读不出来就退回 HTTP 状态 */ }
    return { ok: false, reason: detail.length > 0 ? `HTTP ${status}：${detail}` : `HTTP ${status}` }
  }
  let body
  try {
    body = await response.json()
  } catch (error) {
    return { ok: false, reason: `返回不是 JSON：${String(error?.message ?? error)}` }
  }
  if (!isObject(body) || body.ok !== true) {
    return { ok: false, reason: nonEmpty(body?.error) ? body.error : '返回体没有 ok:true' }
  }
  const artifacts = normalizeArtifacts(body.artifacts)
  return {
    ok: true,
    project: nonEmpty(body.project) ? body.project : '',
    rootSource: body.rootSource === 'session' ? 'session' : body.rootSource === 'config' ? 'config' : '',
    rootReason: nonEmpty(body.rootReason) ? body.rootReason : '',
    generatedAt: typeof body.generatedAt === 'number' && Number.isFinite(body.generatedAt) ? body.generatedAt : 0,
    counts: normalizeCounts(body.counts, artifacts),
    artifacts,
  }
}

/** 覆盖概览：已生成 / 部分可用 /（有草稿才列）草稿 / 未生成。 */
function summaryText(t, counts) {
  if (!isObject(counts)) return ''
  const parts = [
    t('artifacts.summaryReady', { count: counts.ready ?? 0 }),
    t('artifacts.summaryPartial', { count: counts.partial ?? 0 }),
  ]
  if ((counts.draft ?? 0) > 0) parts.push(t('artifacts.summaryDraft', { count: counts.draft }))
  parts.push(t('artifacts.summaryMissing', { count: counts.missing ?? 0 }))
  return parts.join(' · ')
}

function badge({ kind, tone, value, text }) {
  return h('span', {
    className: 'coderef-artifacts__badge',
    'data-kind': kind,
    'data-tone': tone,
    'data-value': value,
  }, text)
}

function renderMeta(meta) {
  return h('div', { className: 'coderef-artifacts__meta' },
    ...meta.map((item, index) => h('span', { key: `meta:${index}`, className: 'coderef-artifacts__meta-item' },
      item.label.length > 0 ? h('b', null, item.label) : null,
      item.value)))
}

function renderItems(t, items, onOpen) {
  return h('ul', { className: 'coderef-artifacts__items' },
    ...items.map((item, index) => {
      const text = item.label.length > 0 && item.value.length > 0
        ? `${item.label}：${item.value}`
        : (item.label || item.value)
      return h('li', { key: `item:${index}`, className: 'coderef-artifacts__item' },
        h('span', { className: 'coderef-artifacts__item-text' }, text),
        item.status.length > 0
          ? h('span', { className: 'coderef-artifacts__item-status' }, item.status)
          : null,
        // 有真实 path 且宿主能打开文件时才给「打开」；否则只展示，不画点不动的按钮。
        item.path.length > 0 && typeof onOpen === 'function'
          ? h('button', {
              type: 'button',
              className: 'coderef-artifacts__open',
              'data-path': item.path,
              title: item.path,
              onClick: () => { onOpen(item.path) },
            }, t('artifacts.open'))
          : null)
    }))
}

function renderAction(action, { t, onOpen, onAsk, onSwitchTab }) {
  const base = { key: `${action.type}:${action.label}`, 'data-action': action.type }
  if (action.type === 'open' && typeof onOpen === 'function') {
    return h('button', {
      ...base,
      type: 'button',
      className: 'coderef-artifacts__action',
      title: action.path,
      onClick: () => { onOpen(action.path) },
    }, action.label)
  }
  if (action.type === 'ask' && typeof onAsk === 'function') {
    return h('button', {
      ...base,
      type: 'button',
      className: 'coderef-artifacts__action',
      onClick: () => { onAsk(action.prompt) },
    }, action.label)
  }
  if (action.type === 'tab' && typeof onSwitchTab === 'function') {
    return h('button', {
      ...base,
      type: 'button',
      className: 'coderef-artifacts__action',
      onClick: () => { onSwitchTab(action.target) },
    }, action.label)
  }
  // 没有对应回调：安全降级为不可点的文本，不画点了没反应的假按钮。
  return h('span', {
    ...base,
    className: 'coderef-artifacts__action is-disabled',
    'data-disabled': 'true',
    'aria-disabled': 'true',
    title: t('artifacts.actionUnavailable'),
  }, action.label)
}

function renderCard(artifact, { t, onOpen, onAsk, onSwitchTab }) {
  const status = STATUS_INFO[artifact.status] ?? UNKNOWN_STATUS
  const source = SOURCE_INFO[artifact.source] ?? { label: 'artifacts.sourceUnknown', tone: 'muted' }
  const coverage = artifact.coverage.length > 0 ? COVERAGE_INFO[artifact.coverage] : null
  const when = formatWhen(artifact.updatedAt ?? 0)

  const children = [
    h('div', { className: 'coderef-artifacts__card-head' },
      h('span', { className: 'coderef-artifacts__name' }, artifact.title),
      h('span', { className: 'coderef-artifacts__badges' },
        badge({ kind: 'status', tone: status.tone, value: artifact.status, text: t(status.label) }),
        badge({ kind: 'source', tone: source.tone, value: artifact.source, text: t(source.label) }),
        coverage === null
          ? null
          : badge({ kind: 'coverage', tone: coverage.tone, value: artifact.coverage, text: t(coverage.label) }))),
    h('div', {
      className: 'coderef-artifacts__time',
      'data-has-time': when.length > 0 ? 'true' : 'false',
    }, when.length > 0 ? t('artifacts.updatedAt', { at: when }) : t('artifacts.noTime')),
  ]
  if (artifact.provenance !== null && artifact.provenance !== undefined) {
    const prov = artifact.provenance
    const lines = []
    if (prov.generator.length > 0) lines.push(t('artifacts.provGenerator', { name: prov.generator }))
    for (const file of prov.files) {
      if (file.fingerprint.length > 0) lines.push(t('artifacts.provFingerprint', { file: file.path, fp: file.fingerprint }))
    }
    lines.push(
      prov.stale === 'true'
        ? t('artifacts.provStaleTrue', { note: prov.note })
        : prov.stale === 'false'
          ? t('artifacts.provStaleFalse')
          : t('artifacts.provStaleUnknown', { note: prov.note }),
    )
    children.push(
      h('div', {
        className: 'coderef-artifacts__provenance',
        'data-stale': prov.stale,
      }, ...lines.map((line, index) => h('div', { key: `prov:${index}` }, line))),
    )
  }
  if (artifact.summary.length > 0) {
    children.push(h('div', { className: 'coderef-artifacts__card-summary' }, artifact.summary))
  }
  if (artifact.relativePath.length > 0) {
    children.push(h('div', {
      className: 'coderef-artifacts__path',
      title: artifact.path.length > 0 ? artifact.path : artifact.relativePath,
    }, artifact.relativePath))
  }
  if (artifact.meta.length > 0) children.push(renderMeta(artifact.meta))
  if (artifact.items.length > 0) children.push(renderItems(t, artifact.items, onOpen))
  if (artifact.actions.length > 0) {
    children.push(h('div', { className: 'coderef-artifacts__actions' },
      ...artifact.actions.map(action => renderAction(action, { t, onOpen, onAsk, onSwitchTab }))))
  }
  return h('div', {
    key: artifact.id,
    className: 'coderef-artifacts__card',
    'data-artifact-id': artifact.id,
    'data-status': artifact.status,
    'data-source': artifact.source,
    ...(artifact.coverage.length > 0 ? { 'data-coverage': artifact.coverage } : {}),
  }, ...children)
}

/** 边界说明卡：借鉴 spidermap 的边界透明，四段固定内容（依据 README）。 */
export function renderBoundary(t) {
  const rows = [
    ['artifacts.boundaryCan', 'artifacts.boundaryCanText'],
    ['artifacts.boundaryCannot', 'artifacts.boundaryCannotText'],
    ['artifacts.boundaryWhere', 'artifacts.boundaryWhereText'],
    ['artifacts.boundaryConfirm', 'artifacts.boundaryConfirmText'],
  ]
  return h('div', { className: 'coderef-artifacts__boundary' },
    h('div', { className: 'coderef-artifacts__boundary-title' }, t('artifacts.boundaryTitle')),
    ...rows.map(([labelKey, textKey]) => h('div', { key: labelKey, className: 'coderef-artifacts__boundary-row' },
      h('b', null, t(labelKey)),
      h('span', null, t(textKey)))))
}

/**
 * 纯渲染：数据状态由调用方给，便于在 node 里断言（不需要 DOM/React 运行时）。
 *
 * @param {object} input
 * @param {{ kind: 'loading'|'ok'|'empty'|'error'|'missing', artifacts?: any[], counts?: any, reason?: string, project?: string, rootSource?: 'session'|'config'|'', rootReason?: string, generatedAt?: number }} input.state
 * @param {(key: string, values?: any) => string} input.t
 * @param {() => void} [input.onRefresh]
 * @param {() => void} [input.onRetry]
 * @param {(path: string) => void} [input.onOpen]
 * @param {(prompt: string) => void} [input.onAsk]
 * @param {(target: string) => void} [input.onSwitchTab]
 * @param {string} [input.notice]
 * @param {any} [input.rootRef] 根节点 ref（组件用来判断所在 panel 是否隐藏）
 */
export function renderArtifacts({
  state, t, onRefresh, onRetry, onOpen, onAsk, onSwitchTab, notice = '', rootRef = undefined,
}) {
  const kind = state?.kind ?? 'loading'
  const artifacts = Array.isArray(state?.artifacts) ? state.artifacts : []
  const hasList = kind === 'ok' || kind === 'empty'
  const retry = () => {
    if (typeof onRetry === 'function') onRetry()
    else if (typeof onRefresh === 'function') onRefresh()
  }

  const head = h('div', { className: 'coderef-artifacts__head' },
    hasList
      ? h('div', { className: 'coderef-artifacts__summary' }, summaryText(t, state?.counts))
      : null,
    h('button', {
      type: 'button',
      className: 'coderef-artifacts__refresh',
      title: t('artifacts.refresh'),
      onClick: () => { if (typeof onRefresh === 'function') onRefresh() },
    }, t('artifacts.refresh')))

  const children = [head, h('div', { className: 'coderef-artifacts__hint' }, t('artifacts.hint'))]

  // 来源要显式：按会话工作区列，和「会话解析不到、退回配置根」不是一回事。
  if (state?.rootSource === 'session' || state?.rootSource === 'config') {
    const bits = [
      state.rootSource === 'session' ? t('artifacts.sourceSession') : t('artifacts.sourceConfig'),
    ]
    const generatedAt = formatWhen(state?.generatedAt)
    if (generatedAt.length > 0) bits.push(t('artifacts.generatedAt', { at: generatedAt }))
    children.push(h('div', {
      className: 'coderef-artifacts__source',
      'data-source': state.rootSource,
      title: nonEmpty(state?.rootReason) ? state.rootReason : '',
    }, bits.join(' · ')))
  }

  if (kind === 'loading') {
    children.push(h('div', { className: 'coderef-artifacts__state' }, t('artifacts.loading')))
  } else if (kind === 'empty') {
    children.push(h('div', { className: 'coderef-artifacts__state' },
      h('div', { className: 'coderef-artifacts__state-text' }, t('artifacts.empty')),
      h('div', { className: 'coderef-artifacts__state-note' }, t('artifacts.emptyHint')),
      h('button', {
        type: 'button',
        className: 'coderef-artifacts__retry',
        onClick: retry,
      }, t('artifacts.retry'))))
  } else if (kind === 'missing') {
    children.push(h('div', { className: 'coderef-artifacts__state is-warn', 'aria-live': 'polite' },
      h('div', { className: 'coderef-artifacts__state-text' }, t('artifacts.missing')),
      h('button', {
        type: 'button',
        className: 'coderef-artifacts__retry',
        onClick: retry,
      }, t('artifacts.retry'))))
  } else if (kind === 'error') {
    children.push(h('div', { className: 'coderef-artifacts__state is-error', role: 'alert', 'aria-live': 'assertive' },
      h('div', { className: 'coderef-artifacts__state-text' },
        t('artifacts.unreadable', { reason: state?.reason ?? '未知原因' })),
      h('button', {
        type: 'button',
        className: 'coderef-artifacts__retry',
        onClick: retry,
      }, t('artifacts.retry'))))
  } else {
    for (const artifact of artifacts) {
      children.push(renderCard(artifact, { t, onOpen, onAsk, onSwitchTab }))
    }
  }

  if (notice.length > 0) {
    children.push(h('div', { className: 'coderef-artifacts__notice', role: 'alert', 'aria-live': 'polite' }, notice))
  }
  // 图例 + 边界说明卡永远在页签底部（任何状态下都在），口径透明不随加载失败消失。
  children.push(h('div', { className: 'coderef-artifacts__legend' }, t('artifacts.legend')))
  children.push(renderBoundary(t))
  return h('div', { className: 'coderef-artifacts', ...(rootRef !== undefined ? { ref: rootRef } : {}) }, ...children)
}

/**
 * 面板组件：挂载即读一次；快照变化（refreshToken）、面板重新可见、每 30 秒
 * 自动重读；另有手动「刷新」与错误态「重试」。
 *
 * @param {any} props 侧栏注入（sessionId / openFile / askAssistant / onSwitchTab / t / refreshToken）
 */
export function ArtifactsTab(props) {
  const t = makeT(props?.t)
  const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
  const refreshToken = props?.refreshToken
  const pollMs = typeof props?.pollMs === 'number' && Number.isFinite(props.pollMs) && props.pollMs > 0
    ? props.pollMs
    : POLL_MS
  const hostRef = useRef(null)
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState({ kind: 'loading', artifacts: [] })
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    // 所在侧栏面板被隐藏（切到别的页签）时：不轮询、不重读。
    const panelHidden = () => {
      const node = hostRef.current
      return node !== null && node !== undefined && typeof node.closest === 'function' && node.closest('[hidden]') !== null
    }
    const applyState = (next) => {
      // 数据没变（忽略清单时间 generatedAt）就复用旧对象，React 不会重渲染。
      setState(prev => (stateSignature(prev) === stateSignature(next) ? prev : next))
    }
    const load = async () => {
      if (pageHidden()) return
      const result = await fetchArtifacts(undefined, sessionId)
      if (cancelled) return
      // 请求期间页面/面板转隐：不要在后头偷偷更新状态。
      if (pageHidden() || panelHidden()) return
      if (result.ok) {
        applyState({
          kind: result.artifacts.length > 0 ? 'ok' : 'empty',
          artifacts: result.artifacts,
          counts: result.counts,
          project: result.project,
          rootSource: result.rootSource,
          rootReason: result.rootReason,
          generatedAt: result.generatedAt,
        })
      } else if (result.missing === true) {
        applyState({ kind: 'missing', artifacts: [], reason: result.reason })
      } else {
        applyState({ kind: 'error', artifacts: [], reason: result.reason })
      }
    }
    // 首次挂载先读一次（侧栏其它页签也能拿到数据），但页面本身不可见时不发请求。
    if (!pageHidden()) void load()
    const timer = setInterval(() => {
      if (pageHidden() || panelHidden()) return
      void load()
    }, pollMs)
    const onVisible = () => {
      if (pageHidden() || panelHidden()) return
      void load()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible)
    }
    // 面板从隐藏变为可见（切回成果页签）时补读一次；隐藏变化本身不触发请求。
    const node = hostRef.current
    const panel = node !== null && node !== undefined && typeof node.closest === 'function'
      ? (node.closest('.coderef-assistant__panel') ?? node.closest('[role="tabpanel"]'))
      : null
    let observer = null
    const view = (node !== null && node !== undefined && node.ownerDocument ? node.ownerDocument.defaultView : null)
      ?? (typeof window !== 'undefined' ? window : null)
    const MutationObserverImpl = view !== null && typeof view.MutationObserver === 'function'
      ? view.MutationObserver
      : (typeof MutationObserver === 'function' ? MutationObserver : null)
    if (panel !== null && MutationObserverImpl !== null) {
      observer = new MutationObserverImpl(() => {
        if (pageHidden() || panelHidden()) return
        void load()
      })
      observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] })
    }
    return () => {
      cancelled = true
      clearInterval(timer)
      if (observer !== null) observer.disconnect()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisible)
      }
    }
  }, [sessionId, refreshToken, nonce, pollMs])

  const canOpen = typeof props?.openFile === 'function'
  const canAsk = typeof props?.askAssistant === 'function'
  const canSwitch = typeof props?.onSwitchTab === 'function'

  const handleOpen = async (path) => {
    setNotice('')
    if (!canOpen) {
      setNotice(`${t('artifacts.openFailed')}当前宿主不支持打开文件`)
      return
    }
    try {
      const result = await props.openFile(path)
      if (result !== undefined && result !== null && result.ok === false) {
        setNotice(`${t('artifacts.openFailed')}${String(result.error ?? '未知原因')}`)
      }
    } catch (error) {
      setNotice(`${t('artifacts.openFailed')}${String(error?.message ?? error)}`)
    }
  }

  const handleAsk = async (prompt) => {
    setNotice('')
    if (!canAsk) return
    try {
      const result = await props.askAssistant(prompt)
      if (result !== undefined && result !== null && result.ok === false) {
        setNotice(result.error ? String(result.error) : t('artifacts.askFailed'))
      }
    } catch (error) {
      setNotice(`${t('artifacts.askFailed')}（${String(error?.message ?? error)}）`)
    }
  }

  return renderArtifacts({
    state,
    t,
    rootRef: hostRef,
    onRefresh: () => setNonce(value => value + 1),
    onRetry: () => {
      setState({ kind: 'loading', artifacts: [] })
      setNonce(value => value + 1)
    },
    onOpen: canOpen ? path => { void handleOpen(path) } : undefined,
    onAsk: canAsk ? prompt => { void handleAsk(prompt) } : undefined,
    onSwitchTab: canSwitch ? target => { props.onSwitchTab(target) } : undefined,
    notice,
  })
}
