/**
 * 插件侧「模型跟随 DSH 默认」：支持表 / plan / env 构造 / 偏好读写 / 选项归一 / 宿主综合解析。
 *
 * 红线：凭据值只进 env（内存），view / options 的序列化结果里绝不能出现。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LLM_SUPPORTED_PROVIDERS,
  buildLlmEnv,
  collectLlmOptions,
  llmPreferencePath,
  normalizeModels,
  normalizeProviders,
  readLlmPreference,
  resolveLlmForHost,
  resolveLlmPlan,
  writeLlmPreference,
} from '../src/llm-model.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const SECRET = 'sk-test-secret-value-never-should-leak-9f3a'
const OPENCODE_BASE = 'https://opencode.ai/inference/go/openai/v1'

await check('支持表只放 opencode-go，字段齐全', () => {
  assert.deepEqual(Object.keys(LLM_SUPPORTED_PROVIDERS), ['opencode-go'])
  const spec = LLM_SUPPORTED_PROVIDERS['opencode-go']
  assert.equal(spec.baseUrl, OPENCODE_BASE)
  assert.equal(spec.apiKeyRef, 'OPENCODE_GO_API_KEY')
  assert.match(spec.label, /opencode-go/)
  assert.equal(LLM_SUPPORTED_PROVIDERS.deepseek, undefined)
})

await check('resolveLlmPlan：pref 优先 → ok', () => {
  const plan = resolveLlmPlan({
    pref: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    dshCurrent: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  assert.equal(plan.kind, 'ok')
  assert.deepEqual(plan.target, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(plan.spec.baseUrl, OPENCODE_BASE)
})

await check('resolveLlmPlan：pref=null 跟随 dshCurrent → ok（source 由上层判定）', () => {
  const plan = resolveLlmPlan({ pref: null, dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } })
  assert.equal(plan.kind, 'ok')
  assert.deepEqual(plan.target, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

await check('resolveLlmPlan：不支持的 provider → unsupported（即使 dshCurrent 可用也不悄悄改选）', () => {
  const plan = resolveLlmPlan({
    pref: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    dshCurrent: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  assert.equal(plan.kind, 'ok')
  const p2 = resolveLlmPlan({
    pref: { provider: 'deepseek', model: 'deepseek-chat' },
    dshCurrent: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  })
  assert.equal(p2.kind, 'unsupported')
  assert.deepEqual(p2.target, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.match(p2.warning, /deepseek/)
  const p3 = resolveLlmPlan({ pref: null, dshCurrent: { provider: 'openai', model: 'gpt-x' } })
  assert.equal(p3.kind, 'unsupported')
})

await check('resolveLlmPlan：两者皆空 / 缺字段 → none', () => {
  assert.deepEqual(resolveLlmPlan({ pref: null, dshCurrent: null }), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan({}), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan({ pref: { provider: 'opencode-go', model: '  ' }, dshCurrent: null }), { kind: 'none' })
})

await check('buildLlmEnv：有凭据 → openai + baseUrl + model + key', () => {
  const plan = resolveLlmPlan({ pref: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
  const built = buildLlmEnv({ plan, credentialValue: SECRET })
  assert.ok(built && built.env)
  assert.deepEqual(built.env, {
    CODEREF_MODEL: 'deepseek-v4.1-flash',
    CODEREF_PROVIDER: 'openai',
    CODEREF_BASE_URL: OPENCODE_BASE,
    CODEREF_API_KEY: SECRET,
  })
})

await check('buildLlmEnv：空/空白凭据或非 ok plan → null（不覆盖）', () => {
  const plan = resolveLlmPlan({ pref: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
  assert.equal(buildLlmEnv({ plan, credentialValue: '' }), null)
  assert.equal(buildLlmEnv({ plan, credentialValue: '   ' }), null)
  assert.equal(buildLlmEnv({ plan, credentialValue: null }), null)
  assert.equal(buildLlmEnv({ plan: { kind: 'none' }, credentialValue: SECRET }), null)
  assert.equal(buildLlmEnv({ plan: { kind: 'unsupported', target: { provider: 'deepseek', model: 'x' } }, credentialValue: SECRET }), null)
  assert.equal(buildLlmEnv({}), null)
})

await check('llmPreferencePath：~/.coderef/dsh-llm.json，可用 home 覆盖', () => {
  const p = llmPreferencePath('/tmp/fake-home')
  assert.equal(p, join('/tmp/fake-home', '.coderef', 'dsh-llm.json'))
  assert.match(llmPreferencePath(), /\.coderef[\\/]dsh-llm\.json$/)
})

const work = mkdtempSync(join(tmpdir(), 'coderef-llm-model-'))
const prefFile = join(work, '.coderef', 'dsh-llm.json')

await check('readLlmPreference：文件不存在 → null', () => {
  assert.equal(readLlmPreference(join(work, 'nope.json')), null)
})

await check('writeLlmPreference：写入（mkdir -p + updatedAt）→ 读回一致', () => {
  const res = writeLlmPreference({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, prefFile)
  assert.equal(res.ok, true)
  assert.deepEqual(res.preference, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(existsSync(prefFile), true)
  const raw = JSON.parse(readFileSync(prefFile, 'utf8'))
  assert.equal(raw.provider, 'opencode-go')
  assert.equal(raw.model, 'deepseek-v4.1-flash')
  assert.equal(typeof raw.updatedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(raw.updatedAt)))
  assert.deepEqual(readLlmPreference(prefFile), { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

await check('writeLlmPreference(null) → 删除偏好；read → null', () => {
  const res = writeLlmPreference(null, prefFile)
  assert.equal(res.ok, true)
  assert.equal(res.preference, null)
  assert.equal(existsSync(prefFile), false)
  assert.equal(readLlmPreference(prefFile), null)
  // 再删一次（已不存在）也不抛
  assert.equal(writeLlmPreference(null, prefFile).ok, true)
})

await check('readLlmPreference：坏 JSON / 非对象 / 空字段 → null', () => {
  const bad = join(work, 'bad.json')
  writeFileSync(bad, '{not json', 'utf8')
  assert.equal(readLlmPreference(bad), null)
  writeFileSync(bad, JSON.stringify(['x']), 'utf8')
  assert.equal(readLlmPreference(bad), null)
  writeFileSync(bad, JSON.stringify({ provider: 'opencode-go' }), 'utf8')
  assert.equal(readLlmPreference(bad), null)
  writeFileSync(bad, JSON.stringify({ provider: '', model: 'm' }), 'utf8')
  assert.equal(readLlmPreference(bad), null)
  writeFileSync(bad, JSON.stringify({ provider: 'opencode-go', model: 42 }), 'utf8')
  assert.equal(readLlmPreference(bad), null)
})

await check('writeLlmPreference：非法入参抛清晰 Error 且不写盘', () => {
  const target = join(work, 'never', 'pref.json')
  assert.throws(() => writeLlmPreference({ provider: '', model: 'm' }, target), /provider/)
  assert.throws(() => writeLlmPreference({ provider: 'opencode-go' }, target), /model/)
  assert.throws(() => writeLlmPreference('opencode-go/deepseek-v4.1-flash', target), /llmChoice/)
  assert.throws(() => writeLlmPreference({ provider: 'opencode-go', model: 'm', extra: 1 }, target), /未声明的键/)
  assert.equal(existsSync(target), false)
})

await check('normalizeProviders / normalizeModels：松散形状归一', () => {
  assert.deepEqual(
    normalizeProviders([
      'opencode-go',
      { provider: 'deepseek', displayName: 'DeepSeek' },
      { id: 'anthropic', name: 'Anthropic' },
      { name: 'only-name' },
      null,
      '',
      { id: '  ' },
    ]),
    [
      { provider: 'opencode-go', providerName: 'opencode-go' },
      { provider: 'deepseek', providerName: 'DeepSeek' },
      { provider: 'anthropic', providerName: 'Anthropic' },
      { provider: 'only-name', providerName: 'only-name' },
    ],
  )
  assert.deepEqual(
    normalizeModels([
      'deepseek-v4.1-flash',
      { id: 'm-2', name: 'Model Two' },
      { model: 'm-3', name: 'Model Three' },
      { name: 'm-4' },
      null,
      { id: '' },
    ]),
    [
      { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
      { id: 'm-2', name: 'Model Two' },
      { id: 'm-3', name: 'Model Three' },
      { id: 'm-4', name: 'm-4' },
    ],
  )
  assert.deepEqual(normalizeProviders(null), [])
  assert.deepEqual(normalizeModels({}), [])
})

await check('collectLlmOptions：fake llm 服务 → 每模型一项，supported 按支持表', async () => {
  const ctx = fakeCtx({
    llm: {
      async listProviders() {
        return ['opencode-go', { provider: 'deepseek', displayName: 'DeepSeek（官方）' }]
      },
      async listModels(provider) {
        if (provider === 'opencode-go') {
          return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', description: 'x' }, 'other-model']
        }
        return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
      },
    },
  })
  const res = await collectLlmOptions({ ctx })
  assert.equal(res.warning, undefined)
  assert.deepEqual(res.options, [
    { provider: 'opencode-go', providerName: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', supported: true },
    { provider: 'opencode-go', providerName: 'opencode-go', model: 'other-model', name: 'other-model', supported: true },
    { provider: 'deepseek', providerName: 'DeepSeek（官方）', model: 'deepseek-chat', name: 'DeepSeek Chat', supported: false },
  ])
})

await check('collectLlmOptions：listModels 部分失败 → warning，其余照出', async () => {
  const ctx = fakeCtx({
    llm: {
      async listProviders() { return ['opencode-go', 'broken'] },
      async listModels(provider) {
        if (provider === 'broken') throw new Error('boom')
        return ['deepseek-v4.1-flash']
      },
    },
  })
  const res = await collectLlmOptions({ ctx })
  assert.equal(res.options.length, 1)
  assert.equal(res.options[0].supported, true)
  assert.match(res.warning, /broken/)
})

await check('collectLlmOptions：listProviders 抛错 / 无 llm 服务 → options: []，不抛', async () => {
  const failing = fakeCtx({ llm: { async listProviders() { throw new Error('down') }, async listModels() { return [] } } })
  const r1 = await collectLlmOptions({ ctx: failing })
  assert.deepEqual(r1.options, [])
  assert.match(r1.warning, /down/)
  assert.deepEqual(await collectLlmOptions({ ctx: fakeCtx({}) }), { options: [] })
  assert.deepEqual(await collectLlmOptions({ ctx: null }), { options: [] })
})

await check('resolveLlmForHost：偏好命中 + 凭据可取 → env 正确、source=preference、view 无 key', async () => {
  const resolvedRefs = []
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    credentials: {
      async resolve(ref) {
        resolvedRefs.push(ref)
        return { value: SECRET, source: 'dsh-store' }
      },
    },
    llm: {
      async listProviders() { return ['opencode-go'] },
      async listModels() { return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
    },
  })
  const res = await resolveLlmForHost({ ctx, pref: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
  assert.deepEqual(resolvedRefs, ['OPENCODE_GO_API_KEY'])
  assert.deepEqual(res.env, {
    CODEREF_MODEL: 'deepseek-v4.1-flash',
    CODEREF_PROVIDER: 'openai',
    CODEREF_BASE_URL: OPENCODE_BASE,
    CODEREF_API_KEY: SECRET,
  })
  assert.deepEqual(res.view.dshCurrent, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.deepEqual(res.view.preference, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(res.view.effective, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: OPENCODE_BASE,
    source: 'preference',
  })
  assert.equal(res.options.length, 1)
  assert.equal(res.options[0].supported, true)
  // 凭据值绝不能出现在 view / options 的任何序列化形态里
  const exposed = JSON.stringify({ view: res.view, options: res.options, warning: res.warning ?? null })
  assert.equal(exposed.includes(SECRET), false)
  assert.equal(exposed.includes('CODEREF_API_KEY'), false)
})

await check('resolveLlmForHost：pref=null 跟随 DSH 默认 → source=dsh-default', async () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'medium' }) },
    credentials: { async resolve(ref) { assert.equal(ref, 'OPENCODE_GO_API_KEY'); return SECRET } },
  })
  const res = await resolveLlmForHost({ ctx, pref: null })
  assert.equal(res.env.CODEREF_MODEL, 'deepseek-v4.1-flash')
  assert.equal(res.env.CODEREF_API_KEY, SECRET)
  assert.deepEqual(res.view.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(res.view.preference, null)
  assert.equal(res.view.effective.source, 'dsh-default')
  assert.deepEqual(res.options, [])
})

await check('resolveLlmForHost：凭据解析为空 → env null、effective=env-fallback + warning', async () => {
  const prev = snapshotEnv(['CODEREF_MODEL', 'CODEREF_PROVIDER', 'CODEREF_BASE_URL'])
  try {
    process.env.CODEREF_MODEL = 'deepseek-v4-flash'
    process.env.CODEREF_PROVIDER = 'deepseek'
    delete process.env.CODEREF_BASE_URL
    const ctx = fakeCtx({
      agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
      credentials: { async resolve() { return undefined } },
    })
    const res = await resolveLlmForHost({ ctx, pref: null })
    assert.equal(res.env, null)
    assert.equal(res.view.effective.source, 'env-fallback')
    assert.equal(res.view.effective.model, 'deepseek-v4-flash')
    assert.equal(res.view.effective.provider, 'deepseek')
    assert.equal(res.view.effective.baseUrl, null)
    assert.match(res.view.effective.warning, /OPENCODE_GO_API_KEY/)
    assert.equal(JSON.stringify(res.view).includes(SECRET), false)
  } finally {
    restoreEnv(prev)
  }
})

await check('resolveLlmForHost：credentials.resolve 抛错 / 无 credentials 服务 → env null 不抛', async () => {
  const throwing = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
    credentials: { async resolve() { throw new Error('vault locked') } },
  })
  const r1 = await resolveLlmForHost({ ctx: throwing, pref: null })
  assert.equal(r1.env, null)
  assert.match(r1.view.effective.warning, /OPENCODE_GO_API_KEY/)

  const noCreds = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
  })
  const r2 = await resolveLlmForHost({ ctx: noCreds, pref: null })
  assert.equal(r2.env, null)
})

await check('resolveLlmForHost：不支持的 provider → env null + warning', async () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    credentials: { async resolve() { return SECRET } },
  })
  const res = await resolveLlmForHost({ ctx, pref: null })
  assert.equal(res.env, null)
  assert.equal(res.view.effective.source, 'env-fallback')
  assert.match(res.view.effective.warning, /deepseek/)
})

await check('resolveLlmForHost：无任何宿主服务（旧宿主/单测 fake ctx）→ env null 不抛，effective 回显 env', async () => {
  const prev = snapshotEnv(['CODEREF_MODEL', 'CODEREF_PROVIDER', 'CODEREF_BASE_URL'])
  try {
    delete process.env.CODEREF_MODEL
    delete process.env.CODEREF_PROVIDER
    delete process.env.CODEREF_BASE_URL
    const res = await resolveLlmForHost({ ctx: fakeCtx({}), pref: null })
    assert.equal(res.env, null)
    assert.equal(res.view.dshCurrent, null)
    assert.equal(res.view.preference, null)
    assert.deepEqual(res.view.effective, { provider: null, model: null, baseUrl: null, source: 'env-fallback' })
    assert.deepEqual(res.options, [])
    // ctx=null 也不抛
    const r2 = await resolveLlmForHost({ ctx: null, pref: null })
    assert.equal(r2.env, null)
  } finally {
    restoreEnv(prev)
  }
})

await check('resolveLlmForHost：ctx.get 抛错（Cordis inject 门控）也不抛', async () => {
  const ctx = {
    get() { throw new Error("cannot get property 'llm' without inject") },
    reflect: { get() { throw new Error('nope') } },
  }
  const res = await resolveLlmForHost({ ctx, pref: null })
  assert.equal(res.env, null)
  assert.deepEqual(res.options, [])
})

await check('resolveLlmForHost：pref 省略时读偏好文件（不存在 → 跟随 DSH 默认）', async () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
    credentials: { async resolve() { return SECRET } },
  })
  // 测试机上 ~/.coderef/dsh-llm.json 可能不存在；只要两分支自洽即可
  const onDisk = readLlmPreference()
  const res = await resolveLlmForHost({ ctx })
  if (onDisk === null) {
    assert.equal(res.view.effective.source, 'dsh-default')
    assert.equal(res.env?.CODEREF_MODEL, 'deepseek-v4.1-flash')
  } else {
    assert.deepEqual(res.view.preference, onDisk)
  }
})

// ── helpers ────────────────────────────────────────────────────────────────

/** 模拟宿主 ctx：只实现 reflect.get / get，其余属性读取抛错（贴近 Cordis 严格代理）。 */
function fakeCtx(services = {}) {
  const base = {
    reflect: {
      get(name, required = true) {
        if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
        if (required) throw new Error(`cannot get property '${name}' without inject`)
        return undefined
      },
    },
    get(name) { return services[name] },
  }
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') return undefined
      throw new Error(`cannot get property '${String(prop)}' without inject`)
    },
  })
}

function snapshotEnv(names) {
  const snap = {}
  for (const name of names) snap[name] = process.env[name]
  return snap
}

function restoreEnv(snap) {
  for (const [name, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

try {
  rmSync(work, { recursive: true, force: true })
} catch { /* 清理失败不影响结论 */ }

console.log(`\n${passed} checks passed`)
