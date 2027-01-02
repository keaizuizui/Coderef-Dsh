/**
 * 配置路由 × LLM 视图（6.7.11：模型来自 DSH 辅助模型，插件不再保存偏好）：
 *   - GET 仍带 `llm` 段（dshCurrent / preference:null / effective / options），形状与 6.7.10 一致；
 *   - POST 只接受既有 settings 键；已撤回的 `llmChoice` 按未知键拒绝（400，不落盘、不改 runtime）；
 *   - 响应里 preference 恒为 null，llmView 抛错时永不 500，effective 绝不透传 key 类字段。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { CONFIG_ROUTE_PATH, createConfigRouteHandler } from '../src/config-route.js'
import { settingsPathOf } from '../src/config-store.js'
import { resolveLlmForHost } from '../src/llm-model.js'

const SECRET = 'sk-route-secret-should-never-appear-77c1'
const BASE = 'https://opencode.ai/inference/go/openai/v1'
const SETTINGS = settingsPathOf('C:/fake-project')

const files = new Map()
const fs = {
  readFileSync: (p) => {
    if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return files.get(p)
  },
  writeFileSync: (p, text) => { files.set(p, text) },
  renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  mkdirSync: () => {},
}

/** 模拟宿主 ctx：辅助模型槽固定解析到 opencode-go，凭据可解析。 */
function hostCtx({ route = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } = {}) {
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    credentials: { async resolve(ref) { assert.equal(ref, 'OPENCODE_GO_API_KEY'); return { value: SECRET } } },
  }
  return {
    reflect: {
      get(name, required = true) {
        if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
        if (required) throw new Error(`cannot get property '${name}' without inject`)
        return undefined
      },
    },
    get(name) { return services[name] },
    get slot() { return { resolve: async () => ({ route }) } },
  }
}

/** 贴近 index.js 的 llmView：真实走 resolveLlmForHost，只回 view + options（绝不回 env）。 */
function realLlmView(options = {}) {
  const ctx = hostCtx(options)
  return async () => {
    const resolved = await resolveLlmForHost({ ctx, slot: ctx.slot })
    return {
      ...resolved.view,
      options: resolved.options,
      ...(resolved.warning ? { warning: resolved.warning } : {}),
    }
  }
}

function makeHandle(extra = {}) {
  const runtime = { confirm: 'auto', auditAuto: 'auto' }
  const handle = createConfigRouteHandler({
    projectRoot: 'C:/fake-project',
    runtime,
    fs,
    ...extra,
  })
  async function call(method, body) {
    const req = new EventEmitter()
    req.method = method
    req.url = CONFIG_ROUTE_PATH
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) { this.text = text },
    }
    const p = handle(req, res)
    if (method === 'POST') {
      req.emit('data', Buffer.from(body))
      req.emit('end')
    }
    await p
    return { status: res.statusCode, body: JSON.parse(res.text), raw: res.text }
  }
  return { call, runtime }
}

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const resetAll = () => { files.clear() }

await check('无 llmView：GET 返回默认 llm 结构（preference 恒为 null），状态 200', async () => {
  resetAll()
  const { call } = makeHandle()
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.llm, {
    dshCurrent: null,
    preference: null,
    effective: null,
    options: [],
  })
  assert.equal(r.raw.includes(SECRET), false)
})

await check('有 llmView（真实 resolveLlmForHost）：GET 带回 dshCurrent / preference:null / effective(auxiliary) / options', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: realLlmView() })
  const r1 = await call('GET')
  assert.equal(r1.status, 200)
  assert.deepEqual(r1.body.llm.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(r1.body.llm.preference, null)
  assert.deepEqual(r1.body.llm.effective, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: BASE,
    source: 'auxiliary',
  })
  assert.deepEqual(r1.body.llm.options, [])
  assert.equal('warning' in r1.body.llm, false)
  // 凭据值 / env 键名绝不能出现在响应里
  assert.equal(r1.raw.includes(SECRET), false)
  assert.equal(r1.raw.includes('CODEREF_API_KEY'), false)
  assert.equal('env' in r1.body.llm, false)
  // 原有字段不变
  assert.deepEqual(r1.body.editable, ['confirm', 'auditAuto', 'hiddenStates'])
  assert.equal(r1.body.config.confirm, 'auto')
})

await check('有 llmView（不支持的 provider）：GET 回 env-fallback effective + warning，仍 200', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: realLlmView({ route: { provider: 'deepseek', model: 'deepseek-chat' } }) })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.llm.effective.source, 'env-fallback')
  assert.match(r.body.llm.effective.warning, /deepseek/)
  assert.deepEqual(r.body.llm.dshCurrent, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(r.body.llm.preference, null)
})

await check('llmView 即使带了 preference 也会被强制为 null（插件不再保存偏好）', async () => {
  resetAll()
  const { call } = makeHandle({
    llmView: async () => ({
      dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      preference: { provider: 'opencode-go', model: 'stale-pref' },
      effective: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseUrl: BASE, source: 'auxiliary' },
      options: [{ provider: 'opencode-go', providerName: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', supported: true }],
    }),
  })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.llm.preference, null)
  assert.equal(r.body.llm.options.length, 1)
  assert.equal(r.body.llm.options[0].supported, true)
})

await check('GET：llmView 抛错 → 仍 200（永不 500），带 warning 降级', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: async () => { throw new Error('host down') } })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.llm.dshCurrent, null)
  assert.equal(r.body.llm.preference, null)
  assert.equal(r.body.llm.effective, null)
  assert.deepEqual(r.body.llm.options, [])
  assert.match(r.body.llm.warning, /host down/)
})

await check('GET：effective 里被塞进来的 key 类字段不会透传', async () => {
  resetAll()
  const { call } = makeHandle({
    llmView: async () => ({
      dshCurrent: null,
      preference: null,
      effective: { provider: 'opencode-go', model: 'm', baseUrl: BASE, source: 'auxiliary', apiKey: SECRET, CODEREF_API_KEY: SECRET },
      options: [],
    }),
  })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.raw.includes(SECRET), false)
  assert.equal('apiKey' in r.body.llm.effective, false)
  assert.equal('CODEREF_API_KEY' in r.body.llm.effective, false)
})

await check('POST llmChoice:{provider,model}（单独或搭配设置）→ 按未知键 400，不写文件、runtime 不变', async () => {
  resetAll()
  const { call, runtime } = makeHandle({ llmView: realLlmView() })
  const bodies = [
    { llmChoice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
    { confirm: 'review', llmChoice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
    { llmChoice: null },
    { llmChoice: 'opencode-go/deepseek-v4.1-flash' },
    { confirm: 'review', llmChoice: { provider: 'opencode-go', model: 'm' }, evil: 1 },
  ]
  for (const body of bodies) {
    const r = await call('POST', JSON.stringify(body))
    assert.equal(r.status, 400, `应拒绝：${JSON.stringify(body)}`)
    assert.equal(r.body.ok, false)
    assert.match(r.body.error, /不接受未声明的配置键/)
    assert.match(r.body.error, /llmChoice/)
    assert.equal('saved' in r.body, false)
    assert.equal(runtime.confirm, 'auto', '被拒绝的请求不能顺手改 runtime')
    assert.equal(files.has(SETTINGS), false, '被拒绝的请求不能写 settings.json')
  }
})

await check('POST 未知键仍被拒绝 → 400 且不落盘', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: realLlmView() })
  const r = await call('POST', JSON.stringify({ confirm: 'auto', evil: 1 }))
  assert.equal(r.status, 400)
  assert.match(r.body.error, /不接受未声明的配置键/)
  assert.equal(files.has(SETTINGS), false)
})

await check('POST 合法 settings（不带 llmChoice）→ 200 saved，响应无 llmChoice 字段，llm 段照常回', async () => {
  resetAll()
  const { call, runtime } = makeHandle({ llmView: realLlmView() })
  const r = await call('POST', JSON.stringify({ confirm: 'strict' }))
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.saved, true)
  assert.equal(r.body.config.confirm, 'strict')
  assert.equal(runtime.confirm, 'strict')
  assert.equal('llmChoice' in r.body, false, 'llmChoice 响应字段已撤回')
  const settings = JSON.parse(files.get(SETTINGS))
  assert.equal(settings.confirm, 'strict')
  assert.equal('llmChoice' in settings, false)
  assert.equal(r.body.llm.preference, null)
  assert.equal(r.body.llm.effective.source, 'auxiliary')
  assert.equal(r.raw.includes(SECRET), false)
  // 再 GET 一次读回
  const g = await call('GET')
  assert.equal(g.body.config.confirm, 'strict')
  assert.equal(g.body.llm.preference, null)
  assert.deepEqual(g.body.llm.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

await check('POST 空对象 {} → 200（不写文件），回显当前配置与 llm 段', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: realLlmView() })
  const r = await call('POST', '{}')
  assert.equal(r.status, 200)
  assert.equal(r.body.saved, true)
  assert.equal(files.has(SETTINGS), false)
  assert.equal(r.body.llm.preference, null)
})

await check('POST 非法值（confirm:nope）→ 400 不落盘', async () => {
  resetAll()
  const { call, runtime } = makeHandle({ llmView: realLlmView() })
  const r = await call('POST', JSON.stringify({ confirm: 'nope' }))
  assert.equal(r.status, 400)
  assert.match(r.body.error, /confirm/)
  assert.equal(files.has(SETTINGS), false)
  assert.equal(runtime.confirm, 'auto')
})

await check('POST 坏 JSON / 非对象 JSON → 400', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: realLlmView() })
  assert.equal((await call('POST', '{bad')).status, 400)
  assert.equal((await call('POST', '[]')).status, 400)
  assert.equal((await call('POST', '"x"')).status, 400)
  assert.equal((await call('POST', 'null')).status, 400)
  assert.equal(files.has(SETTINGS), false)
})

await check('llmView 每次现场求值（GET 与 POST 共用），POST 响应反映最新解析', async () => {
  resetAll()
  let route = { provider: 'opencode-go', model: 'model-a' }
  const ctx = {
    reflect: { get() { return undefined } },
    get(name) {
      if (name === 'credentials') return { async resolve() { return SECRET } }
      return undefined
    },
  }
  const llmView = async () => {
    const resolved = await resolveLlmForHost({ ctx, slot: { resolve: async () => ({ route }) } })
    return { ...resolved.view, options: resolved.options }
  }
  const { call } = makeHandle({ llmView })
  const before = await call('GET')
  assert.equal(before.body.llm.effective.model, 'model-a')
  route = { provider: 'opencode-go', model: 'model-b' }
  const after = await call('POST', JSON.stringify({ auditAuto: 'manual' }))
  assert.equal(after.status, 200)
  assert.equal(after.body.llm.effective.model, 'model-b')
  assert.equal(after.body.llm.effective.source, 'auxiliary')
  assert.equal(after.body.llm.preference, null)
})

console.log(`\n${passed} checks passed`)
