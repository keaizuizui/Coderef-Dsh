/**
 * 配置路由 × 模型偏好：GET 带 `llm` 结构、POST 接受 `llmChoice`（写/清偏好）、
 * 非法 llmChoice → 400 不落盘、未知键拒绝规则不变、llmView 抛错时永不 500。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_ROUTE_PATH, createConfigRouteHandler } from '../src/config-route.js'
import { settingsPathOf } from '../src/config-store.js'
import { readLlmPreference, writeLlmPreference } from '../src/llm-model.js'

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

const work = mkdtempSync(join(tmpdir(), 'coderef-config-route-llm-'))
const prefFile = join(work, '.coderef', 'dsh-llm.json')
const preferenceAdapter = {
  read: () => readLlmPreference(prefFile),
  write: value => writeLlmPreference(value, prefFile),
}

/** 模拟 index.js 注入的 llmView：偏好从同一个临时文件读。 */
async function llmViewFromPref() {
  const pref = readLlmPreference(prefFile)
  return {
    dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    preference: pref,
    effective: pref
      ? { provider: pref.provider, model: pref.model, baseUrl: BASE, source: 'preference' }
      : { provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseUrl: BASE, source: 'dsh-default' },
    options: [
      { provider: 'opencode-go', providerName: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', supported: true },
      { provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-chat', name: 'DeepSeek Chat', supported: false },
    ],
  }
}

function makeHandle(extra = {}) {
  const runtime = { confirm: 'auto', auditAuto: 'auto' }
  const handle = createConfigRouteHandler({
    projectRoot: 'C:/fake-project',
    runtime,
    fs,
    llmPreference: preferenceAdapter,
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

const resetAll = () => {
  files.clear()
  try { rmSync(prefFile, { force: true }) } catch { /* ignore */ }
}

await check('无 llmView：GET 返回默认 llm 结构（preference 来自偏好文件），状态 200', async () => {
  resetAll()
  writeLlmPreference({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, prefFile)
  const { call } = makeHandle()
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.llm, {
    dshCurrent: null,
    preference: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    effective: null,
    options: [],
  })
  assert.equal(r.raw.includes(SECRET), false)
})

await check('有 llmView：GET 带回 dshCurrent / preference / effective / options', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: llmViewFromPref })
  const r1 = await call('GET')
  assert.equal(r1.status, 200)
  assert.deepEqual(r1.body.llm.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(r1.body.llm.preference, null)
  assert.deepEqual(r1.body.llm.effective, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: BASE,
    source: 'dsh-default',
  })
  assert.equal(r1.body.llm.options.length, 2)
  assert.equal(r1.body.llm.options[0].supported, true)
  assert.equal(r1.body.llm.options[1].supported, false)
  // 原有字段不变
  assert.deepEqual(r1.body.editable, ['confirm', 'auditAuto', 'hiddenStates'])
  assert.equal(r1.body.config.confirm, 'auto')
})

await check('GET：llmView 抛错 → 仍 200（永不 500），带 warning 降级', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: async () => { throw new Error('host down') } })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.llm.dshCurrent, null)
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
      effective: { provider: 'opencode-go', model: 'm', baseUrl: BASE, source: 'dsh-default', apiKey: SECRET, CODEREF_API_KEY: SECRET },
      options: [],
    }),
  })
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.raw.includes(SECRET), false)
  assert.equal('apiKey' in r.body.llm.effective, false)
  assert.equal('CODEREF_API_KEY' in r.body.llm.effective, false)
})

await check('POST llmChoice:{provider,model} → 写偏好、回显 llmChoice:saved 与新 preference，其余设置照旧', async () => {
  resetAll()
  const { call, runtime } = makeHandle({ llmView: llmViewFromPref })
  const r = await call('POST', JSON.stringify({
    confirm: 'review',
    llmChoice: { provider: ' opencode-go ', model: ' deepseek-v4.1-flash ' },
  }))
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.saved, true)
  assert.equal(r.body.llmChoice, 'saved')
  assert.equal(r.body.config.confirm, 'review')
  assert.equal(runtime.confirm, 'review')
  // 偏好文件真的写了，且进的是 dsh-llm.json 而不是 settings.json
  assert.equal(existsSync(prefFile), true)
  assert.deepEqual(readLlmPreference(prefFile), { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(r.body.llm.preference, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(r.body.llm.effective.source, 'preference')
  const settings = JSON.parse(files.get(SETTINGS))
  assert.equal('llmChoice' in settings, false)
  assert.equal(settings.confirm, 'review')
  // 响应里没有凭据/ key 名
  assert.equal(r.raw.includes(SECRET), false)
  // 再 GET 一次读回
  const g = await call('GET')
  assert.deepEqual(g.body.llm.preference, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(g.body.config.confirm, 'review')
})

await check('POST 仅 llmChoice（没有其它设置键）→ 200 且不写 settings.json', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: llmViewFromPref })
  const r = await call('POST', JSON.stringify({ llmChoice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }))
  assert.equal(r.status, 200)
  assert.equal(r.body.llmChoice, 'saved')
  assert.equal(files.has(SETTINGS), false)
  assert.deepEqual(readLlmPreference(prefFile), { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

await check('POST llmChoice:null → 清除偏好（跟随 DSH 默认），llm 反映 preference=null', async () => {
  resetAll()
  writeLlmPreference({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, prefFile)
  const { call } = makeHandle({ llmView: llmViewFromPref })
  const r = await call('POST', JSON.stringify({ llmChoice: null }))
  assert.equal(r.status, 200)
  assert.equal(r.body.llmChoice, 'saved')
  assert.equal(existsSync(prefFile), false)
  assert.equal(r.body.llm.preference, null)
  assert.equal(r.body.llm.effective.source, 'dsh-default')
  assert.equal(files.has(SETTINGS), false)
})

await check('POST 非法 llmChoice → 400，偏好与设置均不变、不落盘', async () => {
  resetAll()
  writeLlmPreference({ provider: 'opencode-go', model: 'kept-model' }, prefFile)
  const { call, runtime } = makeHandle({ llmView: llmViewFromPref })
  const badChoices = [
    { provider: 'opencode-go' },
    { provider: '', model: 'm' },
    { provider: 'opencode-go', model: '   ' },
    { provider: 123, model: 'm' },
    { provider: 'opencode-go', model: 'm', extra: 'nope' },
    'opencode-go/deepseek-v4.1-flash',
    42,
    [],
    true,
  ]
  for (const bad of badChoices) {
    const r = await call('POST', JSON.stringify({ confirm: 'strict', llmChoice: bad }))
    assert.equal(r.status, 400, `llmChoice=${JSON.stringify(bad)} 应被拒绝`)
    assert.equal(r.body.ok, false)
    assert.equal(typeof r.body.error, 'string')
    assert.ok(r.body.error.length > 0)
    assert.equal(runtime.confirm, 'auto', '非法 llmChoice 时不能顺手改 runtime')
  }
  assert.deepEqual(readLlmPreference(prefFile), { provider: 'opencode-go', model: 'kept-model' })
  assert.equal(files.has(SETTINGS), false)
})

await check('POST 未知键仍被拒绝（含与 llmChoice 同时出现）→ 400 且偏好不被写', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: llmViewFromPref })
  const r1 = await call('POST', JSON.stringify({ confirm: 'auto', evil: 1 }))
  assert.equal(r1.status, 400)
  assert.match(r1.body.error, /不接受未声明的配置键/)
  const r2 = await call('POST', JSON.stringify({ llmChoice: { provider: 'opencode-go', model: 'm' }, evil: 1 }))
  assert.equal(r2.status, 400)
  assert.match(r2.body.error, /不接受未声明的配置键/)
  assert.equal(existsSync(prefFile), false, '未知键拒绝时 llmChoice 不能已落盘')
})

await check('POST 不带 llmChoice：响应无 llmChoice 字段，偏好不被改动', async () => {
  resetAll()
  writeLlmPreference({ provider: 'opencode-go', model: 'kept' }, prefFile)
  const { call } = makeHandle({ llmView: llmViewFromPref })
  const r = await call('POST', JSON.stringify({ confirm: 'strict' }))
  assert.equal(r.status, 200)
  assert.equal('llmChoice' in r.body, false)
  assert.deepEqual(readLlmPreference(prefFile), { provider: 'opencode-go', model: 'kept' })
  assert.equal(r.body.llm.preference.model, 'kept')
})

await check('POST 坏 JSON / 非对象 JSON → 400', async () => {
  resetAll()
  const { call } = makeHandle({ llmView: llmViewFromPref })
  assert.equal((await call('POST', '{bad')).status, 400)
  assert.equal((await call('POST', '[]')).status, 400)
  assert.equal((await call('POST', '"x"')).status, 400)
  assert.equal((await call('POST', 'null')).status, 400)
})

await check('POST 偏好写入抛错（磁盘失败）→ 400 带错误，不崩', async () => {
  resetAll()
  const { call } = makeHandle({
    llmView: llmViewFromPref,
    llmPreference: {
      read: () => null,
      write: () => { throw new Error('disk full') },
    },
  })
  const r = await call('POST', JSON.stringify({ llmChoice: { provider: 'opencode-go', model: 'm' } }))
  assert.equal(r.status, 400)
  assert.match(r.body.error, /disk full/)
})

await check('默认偏好适配器（不注入 llmPreference）：GET 只读真实偏好文件，不写盘', async () => {
  resetAll()
  // 不注入 llmPreference / llmView：走 readLlmPreference() 默认（只读 ~/.coderef/dsh-llm.json）
  const handle = createConfigRouteHandler({ projectRoot: 'C:/fake-project', runtime: { confirm: 'auto', auditAuto: 'auto' }, fs })
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = CONFIG_ROUTE_PATH
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.text = text } }
  await handle(req, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.text)
  assert.deepEqual(Object.keys(body.llm).sort(), ['dshCurrent', 'effective', 'options', 'preference'].sort())
  assert.equal(body.llm.dshCurrent, null)
  assert.equal(body.llm.effective, null)
  assert.deepEqual(body.llm.options, [])
})

try {
  rmSync(work, { recursive: true, force: true })
} catch { /* ignore */ }

console.log(`\n${passed} checks passed`)
