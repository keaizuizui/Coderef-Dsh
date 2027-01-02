/**
 * 配置页「LLM 模型」区（6.7.11，只读展示 + 指引）：
 *   - 模型由 DSH 的「辅助模型」设置决定，CodeRef 不再保存自己的模型偏好；
 *   - GET /plugin/coderef/config 的 llm.effective 被只读展示：provider / model、来源文案、warning；
 *   - 来源只有两种：auxiliary →「DSH 辅助模型（coderef 任务）」/ env-fallback →「回退到环境变量（DSH 辅助模型未生效）」；
 *   - 区内没有 select#coderef-llm（不再有下拉框），有指引文案 LLM_HINT；
 *   - POST 只带 confirm / auditAuto / hiddenStates，不含 llmChoice；保存成功不再有 LLM 重启提示；
 *   - 后端 400 → 错误文案显示在状态栏；
 *   - GET 响应没有 llm → 显示「未读取到模型信息」，不崩。
 *
 * 用 jsdom + react-dom 真挂载 ConfigPage（与 sidebar-redesign.mjs 同一套办法）。
 * 运行：node test/config-llm.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const originalFetch = globalThis.fetch
let handler = () => ({ status: 200, body: { ok: true, source: 'default', config: {} } })
const requests = []
globalThis.fetch = async (url, init = {}) => {
  const entry = { url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined }
  requests.push(entry)
  const { status = 200, body } = handler(entry)
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const cfg = await import('../src/client/config-page.js')
const {
  ConfigPage, LLM_MISSING_TEXT, LLM_HINT, LLM_SOURCE_LABELS,
  llmSourceLabel, normalizeLlmInfo, normalizeForm,
} = cfg

after(() => {
  globalThis.fetch = originalFetch
  dom.window.close()
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const LLM_FULL = {
  dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  preference: null,
  effective: {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    source: 'auxiliary',
    warning: '缺少 CODEDEPLOY_KEY，可能鉴权失败',
  },
  options: [],
}

function configBody(extra = {}) {
  return { ok: true, source: 'settings', config: { confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit'] }, ...extra }
}

async function mountWith(getBody) {
  requests.length = 0
  handler = (req) => (req.method === 'GET' ? { body: getBody } : (mountWith.post ?? { body: configBody() }))
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => { root.render(React.createElement(ConfigPage)) })
  await React.act(async () => { await sleep(20) })
  const unmount = async () => {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
  return { container, root, unmount }
}

async function clickSave(container) {
  const button = container.querySelector('.coderef-config__save')
  await React.act(async () => { button.click() })
  await React.act(async () => { await sleep(20) })
}

const groupByTitle = (container, title) =>
  [...container.querySelectorAll('.coderef-config__group')]
    .find(g => g.querySelector('.coderef-config__group-title')?.textContent === title)

// ── 纯函数契约 ────────────────────────────────────────────────────────────────

test('来源文案只有两种：auxiliary / env-fallback；未知原样、空值「来源未知」', () => {
  assert.deepEqual({ ...LLM_SOURCE_LABELS }, {
    auxiliary: 'DSH 辅助模型（coderef 任务）',
    'env-fallback': '回退到环境变量（DSH 辅助模型未生效）',
  })
  assert.equal(llmSourceLabel('auxiliary'), 'DSH 辅助模型（coderef 任务）')
  assert.equal(llmSourceLabel('env-fallback'), '回退到环境变量（DSH 辅助模型未生效）')
  assert.equal(llmSourceLabel(''), '来源未知')
  assert.equal(llmSourceLabel(null), '来源未知')
  assert.equal(llmSourceLabel('future-source'), 'future-source')
  assert.equal(llmSourceLabel('preference'), 'preference', '旧来源不再有中文标签')
})

test('6.7.10 的下拉/偏好朋友已退场：不再导出 LLM_FOLLOW / parseLlmChoice / llmKey / llmSelectOptions', () => {
  for (const name of ['LLM_FOLLOW', 'LLM_CHOICE_SEP', 'parseLlmChoice', 'llmKey', 'llmSelectOptions', 'choiceFromLlm']) {
    assert.equal(name in cfg, false, `config-page.js 不应再导出 ${name}`)
  }
})

test('normalizeLlmInfo：缺失 llm → present:false；有 llm → 字段归一', () => {
  assert.equal(normalizeLlmInfo(undefined).present, false)
  assert.equal(normalizeLlmInfo(null).present, false)
  assert.equal(normalizeLlmInfo('x').present, false)
  const info = normalizeLlmInfo(LLM_FULL)
  assert.equal(info.present, true)
  assert.deepEqual(info.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(info.preference, null)
  assert.equal(info.effective.source, 'auxiliary')
  assert.equal(info.effective.baseUrl, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(info.effective.warning, LLM_FULL.effective.warning)
  assert.deepEqual(info.options, [])
  assert.equal(normalizeLlmInfo({}).effective, null)
})

test('normalizeForm：只有 confirm / auditAuto / hiddenStates，不含 llmChoice', () => {
  const form = normalizeForm({ confirm: 'strict', llmChoice: { provider: 'x', model: 'y' } })
  assert.deepEqual(form, { confirm: 'strict', auditAuto: 'auto', hiddenStates: [] })
  assert.deepEqual(normalizeForm(null), { confirm: 'auto', auditAuto: 'auto', hiddenStates: [] })
  assert.deepEqual(normalizeForm({ hiddenStates: ['audit', 'bogus', 'report'] }).hiddenStates, ['audit', 'report'])
})

// ── 真挂载：只读展示 ──────────────────────────────────────────────────────────

test('GET 的 llm 被只读展示：生效模型 + 来源（auxiliary）+ warning + 指引，且没有下拉框', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    assert.equal(requests[0].method, 'GET')
    assert.equal(requests[0].url, cfg.CONFIG_ROUTE)
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group, '缺少「LLM 模型」分组')
    const text = group.textContent
    assert.ok(text.includes('CodeRef 使用的模型：'), '缺少「CodeRef 使用的模型：」行')
    assert.ok(text.includes('opencode-go / deepseek-v4.1-flash'), '缺少 effective 的 provider / model 展示')
    assert.ok(text.includes('来源：'), '缺少「来源：」行')
    assert.ok(text.includes('DSH 辅助模型（coderef 任务）'), '缺少 auxiliary 来源文案')
    assert.ok(text.includes(LLM_FULL.effective.warning), '缺少 effective.warning 提示')
    assert.ok(text.includes(`提示：${LLM_FULL.effective.warning}`), 'warning 应以提示行展示')
    assert.ok(text.includes(LLM_HINT), '缺少 LLM 区指引文案')
    assert.ok(text.includes('CodeRef 不保存自己的模型偏好'), '指引应说明不再保存偏好')
    assert.equal(container.querySelector('#coderef-llm'), null, '不应再有 #coderef-llm 下拉框')
    assert.equal(group.querySelector('select'), null, 'LLM 区不应再有任何下拉框')
    assert.equal(group.querySelector('input'), null, 'LLM 区不应再有任何可编辑控件')
    assert.equal(group.querySelector('.coderef-config__warn').textContent, `提示：${LLM_FULL.effective.warning}`)
  } finally {
    await unmount()
  }
})

test('source=env-fallback → 显示「回退到环境变量（DSH 辅助模型未生效）」，无 warning 不显示提示行', async () => {
  const llm = { ...LLM_FULL, effective: { ...LLM_FULL.effective, source: 'env-fallback', warning: '' } }
  const { container, unmount } = await mountWith(configBody({ llm }))
  try {
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group.textContent.includes('回退到环境变量（DSH 辅助模型未生效）'), '缺少 env-fallback 来源文案')
    assert.ok(!group.textContent.includes('DSH 辅助模型（coderef 任务）'), 'env-fallback 不应显示 auxiliary 文案')
    assert.equal(group.querySelector('.coderef-config__warn'), null, '无 warning 时不显示提示行')
    assert.ok(group.textContent.includes('opencode-go / deepseek-v4.1-flash'), '仍应展示 effective 模型')
    assert.ok(group.textContent.includes(LLM_HINT))
  } finally {
    await unmount()
  }
})

test('llm.effective 为 null（有 llm 但未 resolve 出） → 显示「未读取到」，不崩，仍给指引', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: { dshCurrent: null, preference: null, effective: null, options: [] } }))
  try {
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group)
    const values = [...group.querySelectorAll('.coderef-config__value')].map(el => el.textContent)
    assert.deepEqual(values, ['未读取到', '未读取到'])
    assert.equal(group.querySelector('.coderef-config__warn'), null)
    assert.ok(group.textContent.includes(LLM_HINT))
  } finally {
    await unmount()
  }
})

// ── 真挂载：保存 payload ─────────────────────────────────────────────────────

test('保存 → POST 只带 confirm / auditAuto / hiddenStates，不含 llmChoice；成功提示无 LLM 重启句', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.ok(post, '没有发出 POST')
    assert.equal(post.url, cfg.CONFIG_ROUTE)
    assert.deepEqual(post.body, { confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit'] })
    assert.equal('llmChoice' in post.body, false, 'POST body 不应含 llmChoice')
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.textContent.includes('已保存'), '缺少保存成功文案')
    assert.ok(status.textContent.includes('confirm 人闸挂载变更需重启宿主'), '已有重启提示应保留')
    assert.ok(!status.textContent.includes('LLM 模型'), '保存成功文案不应再提 LLM 模型')
    assert.ok(!status.textContent.includes('重启 DSH 后生效'), '不应再有「重启 DSH 后生效」')
    assert.ok(!status.className.includes('is-error'))
  } finally {
    await unmount()
  }
})

test('改 confirm / auditAuto 后保存 → 字段如实进 POST，仍无 llmChoice', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    const confirmSel = container.querySelector('#coderef-confirm')
    const auditSel = container.querySelector('#coderef-audit')
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(confirmSel, 'strict')
      confirmSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      setter.call(auditSel, 'auto')
      auditSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.deepEqual(post.body, { confirm: 'strict', auditAuto: 'auto', hiddenStates: ['audit'] })
    assert.equal('llmChoice' in post.body, false)
  } finally {
    await unmount()
  }
})

test('POST 回显新 llm → 只读展示刷新为回显值', async () => {
  const after = {
    ...LLM_FULL,
    effective: { ...LLM_FULL.effective, provider: 'my-vendor', model: 'org/model-7b', source: 'env-fallback', warning: '' },
  }
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    mountWith.post = { body: configBody({ llm: after }) }
    await clickSave(container)
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group.textContent.includes('my-vendor / org/model-7b'), '未展示回显的新模型')
    assert.ok(group.textContent.includes('回退到环境变量（DSH 辅助模型未生效）'))
    assert.equal(group.querySelector('.coderef-config__warn'), null)
  } finally {
    mountWith.post = undefined
    await unmount()
  }
})

test('后端返回 400 → 状态栏显示错误文案（is-error）', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    mountWith.post = { status: 400, body: { ok: false, error: '请求包含未知字段' } }
    await clickSave(container)
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.className.includes('is-error'), '错误状态缺少 is-error')
    assert.ok(status.textContent.includes('请求包含未知字段'), '未显示后端 400 文案')
  } finally {
    mountWith.post = undefined
    await unmount()
  }
})

// ── 后端未升级 / llm 缺失 ────────────────────────────────────────────────────

test('GET 没有 llm 字段 → 显示「未读取到模型信息」，不崩，保存仍可用且 POST 不含 llmChoice', async () => {
  const { container, unmount } = await mountWith(configBody())
  try {
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group, '缺少「LLM 模型」分组')
    assert.ok(group.textContent.includes(LLM_MISSING_TEXT), '缺少未读取到模型信息提示')
    assert.equal(group.querySelector('#coderef-llm'), null, '不应画下拉框')
    assert.equal(group.querySelector('select'), null)
    assert.equal(group.textContent.includes(LLM_HINT), false, '缺失时不展示指引（只给降级文案）')
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.ok(post, '没有发出 POST')
    assert.deepEqual(post.body, { confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit'] })
    assert.equal('llmChoice' in post.body, false, 'POST 不应带 llmChoice')
    assert.ok(container.querySelector('.coderef-config__status').textContent.includes('已保存'))
  } finally {
    await unmount()
  }
})

test('llm 为 null / 非对象 → 同样降级为「未读取到模型信息」，不崩', async () => {
  for (const llm of [null, 'x', 42, []]) {
    const { container, unmount } = await mountWith(configBody({ llm }))
    try {
      const group = groupByTitle(container, 'LLM 模型')
      assert.ok(group.textContent.includes(LLM_MISSING_TEXT), `llm=${JSON.stringify(llm)} 应降级`)
    } finally {
      await unmount()
    }
  }
})
