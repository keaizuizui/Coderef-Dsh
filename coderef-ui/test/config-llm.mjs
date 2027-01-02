/**
 * 配置页「LLM 模型」区（6.7.10）：
 *   - GET /plugin/coderef/config 的 llm 字段被消费：DSH 当前默认 / CodeRef 生效 / 来源文案 / warning / 选项；
 *   - 下拉框第一项是「跟随 DSH 默认」（value=__follow__），保存时 llmChoice 映射为 null；
 *   - 选具体项时 llmChoice = { provider, model }（value 用 \u0000 分隔，provider/model 含 `-` `/` 也不拆错）；
 *   - 保存成功且 LLM 选择变化 → 状态栏提示「LLM 模型：重启 DSH 后生效」；
 *   - 后端 400 → 错误文案显示在状态栏；
 *   - GET 响应没有 llm（后端未升级）→ 显示「未读取到模型信息」，不崩，POST 不带 llmChoice。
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
  ConfigPage, LLM_FOLLOW, LLM_CHOICE_SEP, LLM_MISSING_TEXT, LLM_HINT,
  llmKey, parseLlmChoice, llmSourceLabel, normalizeLlmInfo, normalizeForm, llmSelectOptions,
} = cfg

after(() => {
  globalThis.fetch = originalFetch
  dom.window.close()
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const LLM_FULL = {
  dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  preference: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  effective: {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    source: 'preference',
    warning: '缺少 CODEDEPLOY_KEY，可能鉴权失败',
  },
  options: [
    { provider: 'opencode-go', providerName: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', supported: true },
    { provider: 'my-vendor', providerName: 'My Vendor', model: 'org/model-7b', name: '', supported: true },
    { provider: 'legacy', providerName: 'legacy', model: 'old-chat', name: 'Old Chat', supported: false },
  ],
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

async function choose(container, value) {
  const select = container.querySelector('#coderef-llm')
  assert.ok(select, '找不到 LLM 下拉框 #coderef-llm')
  await React.act(async () => {
    // 绕过 React 的 value tracker（直接赋 select.value 会让 React 以为值没变、吞掉 onChange）。
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(select, value)
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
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

test('choice 编解码：\\u0000 分隔，provider/model 含 `-` `/` 也不会拆错', () => {
  assert.equal(LLM_CHOICE_SEP, '\u0000')
  assert.notEqual(LLM_FOLLOW, '')
  const key = llmKey('open-code/go', 'deepseek/v4.1-flash-x')
  assert.equal(key, 'open-code/go\u0000deepseek/v4.1-flash-x')
  assert.deepEqual(parseLlmChoice(key), { provider: 'open-code/go', model: 'deepseek/v4.1-flash-x' })
  assert.equal(parseLlmChoice(LLM_FOLLOW), null)
  assert.equal(parseLlmChoice(''), null)
  assert.equal(parseLlmChoice(null), null)
  assert.equal(parseLlmChoice(undefined), null)
  assert.equal(parseLlmChoice(42), null)
  assert.equal(parseLlmChoice('no-separator'), null)
})

test('来源文案：preference→侧栏选择 / dsh-default→跟随 DSH 默认 / env-fallback→回退到环境变量', () => {
  assert.equal(llmSourceLabel('preference'), '侧栏选择')
  assert.equal(llmSourceLabel('dsh-default'), '跟随 DSH 默认')
  assert.equal(llmSourceLabel('env-fallback'), '回退到环境变量')
  assert.equal(llmSourceLabel(''), '来源未知')
  assert.equal(llmSourceLabel('future-source'), 'future-source')
})

test('normalizeLlmInfo：缺失 llm → present:false；有 llm → 字段归一', () => {
  assert.equal(normalizeLlmInfo(undefined).present, false)
  assert.equal(normalizeLlmInfo(null).present, false)
  assert.equal(normalizeLlmInfo('x').present, false)
  const info = normalizeLlmInfo(LLM_FULL)
  assert.equal(info.present, true)
  assert.deepEqual(info.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(info.preference, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(info.effective.source, 'preference')
  assert.equal(info.effective.baseUrl, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(info.effective.warning, LLM_FULL.effective.warning)
  assert.equal(info.options.length, 3)
  assert.equal(info.options[2].supported, false)
  assert.equal(normalizeLlmInfo({}).preference, null)
})

test('normalizeForm：有偏好 → 偏好 key；无偏好 → 跟随 DSH 默认', () => {
  const withPref = normalizeForm({ confirm: 'strict' }, normalizeLlmInfo(LLM_FULL))
  assert.equal(withPref.llmChoice, llmKey('opencode-go', 'deepseek-v4.1-flash'))
  assert.equal(withPref.confirm, 'strict')
  const noPref = normalizeForm({}, normalizeLlmInfo({ ...LLM_FULL, preference: null }))
  assert.equal(noPref.llmChoice, LLM_FOLLOW)
  const noLlm = normalizeForm({})
  assert.equal(noLlm.llmChoice, LLM_FOLLOW)
})

test('llmSelectOptions：首项跟随 DSH 默认；名称 / 不支持标注齐全', () => {
  const llm = normalizeLlmInfo(LLM_FULL)
  const options = llmSelectOptions(llm, llmKey('opencode-go', 'deepseek-v4.1-flash'))
  assert.equal(options[0].value, LLM_FOLLOW)
  assert.equal(options[0].label, '跟随 DSH 默认（deepseek-v4.1-flash）')
  assert.equal(options[1].label, 'opencode-go · deepseek-v4.1-flash（DeepSeek V4.1 Flash 1214）')
  assert.equal(options[2].label, 'my-vendor · org/model-7b')
  assert.equal(options[3].label, 'legacy · old-chat（Old Chat）（暂不支持自动接入）')
  const noDsh = llmSelectOptions(normalizeLlmInfo({ ...LLM_FULL, dshCurrent: null }))
  assert.equal(noDsh[0].label, '跟随 DSH 默认（无）')
})

// ── 真挂载：读取与展示 ────────────────────────────────────────────────────────

test('GET 的 llm 被消费：展示 DSH 默认 / 生效模型 + 来源文案 + warning，下拉框选中当前偏好', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    assert.equal(requests[0].method, 'GET')
    assert.equal(requests[0].url, cfg.CONFIG_ROUTE)
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group, '缺少「LLM 模型」分组')
    const text = group.textContent
    assert.ok(text.includes('DSH 当前默认'), '缺少 DSH 当前默认行')
    assert.ok(text.includes('opencode-go / deepseek-v4.1-flash'), '缺省展示 DSH 当前默认模型')
    assert.ok(text.includes('CodeRef 生效'), '缺少 CodeRef 生效行')
    assert.ok(text.includes('（侧栏选择）'), '缺少 preference 来源文案')
    assert.ok(text.includes(LLM_FULL.effective.warning), '缺少 effective.warning 提示')
    assert.ok(text.includes(LLM_HINT), '缺少 LLM 区说明文案')
    const select = container.querySelector('#coderef-llm')
    assert.ok(select, '缺少 #coderef-llm')
    assert.ok(select.className.includes('coderef-config__select'))
    const optionEls = [...select.querySelectorAll('option')]
    assert.equal(optionEls[0].value, LLM_FOLLOW)
    assert.equal(optionEls[0].textContent, '跟随 DSH 默认（deepseek-v4.1-flash）')
    assert.equal(optionEls.length, 4)
    assert.equal(select.value, llmKey('opencode-go', 'deepseek-v4.1-flash'))
  } finally {
    await unmount()
  }
})

test('source=dsh-default / env-fallback 的来源文案分别显示', async () => {
  for (const [source, label] of [['dsh-default', '跟随 DSH 默认'], ['env-fallback', '回退到环境变量']]) {
    const llm = { ...LLM_FULL, preference: null, effective: { ...LLM_FULL.effective, source, warning: '' } }
    const { container, unmount } = await mountWith(configBody({ llm }))
    try {
      const group = groupByTitle(container, 'LLM 模型')
      assert.ok(group.textContent.includes(`（${label}）`), `source=${source} 应显示「${label}」`)
      assert.ok(!group.textContent.includes('提示：'), '无 warning 时不显示提示行')
      assert.equal(container.querySelector('#coderef-llm').value, LLM_FOLLOW, '无偏好时默认跟随 DSH')
    } finally {
      await unmount()
    }
  }
})

// ── 真挂载：保存 payload ─────────────────────────────────────────────────────

test('选「跟随 DSH 默认」保存 → POST llmChoice:null，并提示「LLM 模型：重启 DSH 后生效」', async () => {
  const after = { ...LLM_FULL, preference: null, effective: { ...LLM_FULL.effective, source: 'dsh-default', warning: '' } }
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    mountWith.post = { body: configBody({ llm: after }) }
    await choose(container, LLM_FOLLOW)
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.ok(post, '没有发出 POST')
    assert.equal(post.url, cfg.CONFIG_ROUTE)
    assert.equal(post.body.confirm, 'review')
    assert.equal(post.body.auditAuto, 'manual')
    assert.deepEqual(post.body.hiddenStates, ['audit'])
    assert.ok('llmChoice' in post.body, 'POST body 缺少 llmChoice')
    assert.equal(post.body.llmChoice, null, '跟随 DSH 默认必须映射为 null')
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.textContent.includes('已保存'), '缺少保存成功文案')
    assert.ok(status.textContent.includes('LLM 模型：重启 DSH 后生效'), '缺少重启提示')
    assert.ok(!status.className.includes('is-error'))
    assert.equal(container.querySelector('#coderef-llm').value, LLM_FOLLOW, '保存后下拉框回到跟随')
    assert.ok(groupByTitle(container, 'LLM 模型').textContent.includes('（跟随 DSH 默认）'))
  } finally {
    mountWith.post = undefined
    await unmount()
  }
})

test('选具体选项保存 → POST llmChoice:{provider,model}（含 `-` `/` 的 provider/model 拆对）', async () => {
  const pick = { provider: 'my-vendor', model: 'org/model-7b' }
  const { container, unmount } = await mountWith(configBody({ llm: { ...LLM_FULL, preference: null } }))
  try {
    assert.equal(container.querySelector('#coderef-llm').value, LLM_FOLLOW)
    mountWith.post = {
      body: configBody({ llm: { ...LLM_FULL, preference: pick, effective: { ...LLM_FULL.effective, provider: pick.provider, model: pick.model, warning: '' } } }),
    }
    await choose(container, llmKey(pick.provider, pick.model))
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.deepEqual(post.body.llmChoice, pick)
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.textContent.includes('LLM 模型：重启 DSH 后生效'), 'LLM 选择变化时应提示重启')
  } finally {
    mountWith.post = undefined
    await unmount()
  }
})

test('LLM 选择没变 → 保存成功但不提示重启 DSH', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.deepEqual(post.body.llmChoice, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.textContent.includes('已保存'))
    assert.ok(!status.textContent.includes('重启 DSH 后生效'), '选择未变不应提示 LLM 重启')
  } finally {
    await unmount()
  }
})

test('后端对 llmChoice 返回 400 → 状态栏显示错误文案（is-error）', async () => {
  const { container, unmount } = await mountWith(configBody({ llm: LLM_FULL }))
  try {
    mountWith.post = { status: 400, body: { ok: false, error: 'llmChoice 不是已配置的 provider / model' } }
    await choose(container, LLM_FOLLOW)
    await clickSave(container)
    const status = container.querySelector('.coderef-config__status')
    assert.ok(status.className.includes('is-error'), '错误状态缺少 is-error')
    assert.ok(status.textContent.includes('llmChoice 不是已配置的 provider / model'), '未显示后端 400 文案')
  } finally {
    mountWith.post = undefined
    await unmount()
  }
})

// ── 后端未升级：没有 llm 字段 ────────────────────────────────────────────────

test('GET 没有 llm 字段 → 显示「未读取到模型信息」，不崩，POST 不带 llmChoice', async () => {
  const { container, unmount } = await mountWith(configBody())
  try {
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group, '缺少「LLM 模型」分组')
    assert.ok(group.textContent.includes(LLM_MISSING_TEXT), '缺少未读取到模型信息提示')
    assert.equal(group.querySelector('#coderef-llm'), null, '后端未提供 llm 时不应画下拉框')
    await clickSave(container)
    const post = requests.find(r => r.method === 'POST')
    assert.ok(post, '没有发出 POST')
    assert.ok(!('llmChoice' in post.body), '旧后端不接受未声明键：不应带 llmChoice')
    assert.equal(post.body.confirm, 'review')
    assert.ok(container.querySelector('.coderef-config__status').textContent.includes('已保存'))
  } finally {
    await unmount()
  }
})

test('GET 的 llm 只有部分字段（effective 为 null / preference 指向已下架模型）也不崩', async () => {
  const llm = {
    dshCurrent: null,
    preference: { provider: 'gone', model: 'removed-model' },
    effective: null,
    options: [
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    ],
  }
  const { container, unmount } = await mountWith(configBody({ llm }))
  try {
    const group = groupByTitle(container, 'LLM 模型')
    assert.ok(group.textContent.includes('未读取到'))
    const select = container.querySelector('#coderef-llm')
    assert.equal(select.querySelector('option').textContent, '跟随 DSH 默认（无）')
    assert.equal(select.value, llmKey('gone', 'removed-model'), '已保存偏好不在选项里也要如实回显')
    const labels = [...select.querySelectorAll('option')].map(o => o.textContent)
    assert.ok(labels.includes('gone · removed-model'))
  } finally {
    await unmount()
  }
})
