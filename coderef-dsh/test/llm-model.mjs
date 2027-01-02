/**
 * 插件侧「模型来自 DSH 辅助模型（auxiliary-model）」：支持表 / 任务声明（bindSlot）/
 * plan / env 构造 / 选项归一 / 宿主综合解析。
 *
 * 红线：
 *   - 不再有任何本地模型偏好（~/.coderef/dsh-llm.json 已彻底移除）；
 *   - 凭据值只进 env（内存），view / options 的序列化结果里绝不能出现；
 *   - 不 import 任何 @deepseek-ai/*（L0-0005）。
 */
import assert from 'node:assert/strict'

import * as llmModel from '../src/llm-model.js'
import {
  AUXILIARY_RESOLVE_TIMEOUT_MS,
  CODEREF_AUXILIARY_TASK,
  LLM_SUPPORTED_PROVIDERS,
  bindCoderefAuxiliary,
  buildLlmEnv,
  collectLlmOptions,
  normalizeModels,
  normalizeProviders,
  resolveLlmForHost,
  resolveLlmPlan,
} from '../src/llm-model.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const SECRET = 'sk-test-secret-value-never-should-leak-9f3a'
const OPENCODE_BASE = 'https://opencode.ai/inference/go/openai/v1'

await check('支持表：opencode-go / deepseek-official / sensenova（+ -vision 变体归一）；deepseek-account 不伪装', () => {
  assert.deepEqual(Object.keys(LLM_SUPPORTED_PROVIDERS), ['opencode-go', 'deepseek-official', 'sensenova'])
  const oc = LLM_SUPPORTED_PROVIDERS['opencode-go']
  assert.equal(oc.baseUrl, OPENCODE_BASE)
  assert.equal(oc.apiKeyRef, 'OPENCODE_GO_API_KEY')
  assert.deepEqual([...oc.apiKeyRefs], ['OPENCODE_GO_API_KEY'])
  assert.match(oc.label, /opencode-go/)
  const ds = LLM_SUPPORTED_PROVIDERS['deepseek-official']
  assert.equal(ds.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(ds.apiKeyRef, 'CODEREF_API_KEY')
  assert.deepEqual([...ds.apiKeyRefs], ['CODEREF_API_KEY', 'DEEPSEEK_API_KEY'])
  const sn = LLM_SUPPORTED_PROVIDERS.sensenova
  assert.equal(sn.baseUrl, 'https://token.sensenova.cn/v1')
  assert.equal(sn.apiKeyRef, 'SENSENOVA_API_KEY')
  assert.deepEqual([...sn.apiKeyRefs], ['SENSENOVA_API_KEY'])
  // DeepSeek 账号走 x-dsh-auth-token，不是 API key → 不进支持表
  assert.equal(LLM_SUPPORTED_PROVIDERS['deepseek-account'], undefined)
  // -vision 变体归一到基础 provider
  assert.equal(resolveLlmPlan({ provider: 'opencode-go-vision', model: 'deepseek-v4.1-flash' }).kind, 'ok')
  assert.equal(resolveLlmPlan({ provider: 'opencode-go-vision', model: 'deepseek-v4.1-flash' }).spec.baseUrl, OPENCODE_BASE)
  assert.equal(resolveLlmPlan({ provider: 'sensenova-vision', model: 'sensenova-6.9-flash' }).kind, 'ok')
  assert.equal(resolveLlmPlan({ provider: 'deepseek-official-vision', model: 'deepseek-flash' }).kind, 'ok')
})

await check('任务声明常量：id=coderef、默认跟随默认辅助模型、effort 继承', () => {
  assert.equal(CODEREF_AUXILIARY_TASK.id, 'coderef')
  assert.equal(CODEREF_AUXILIARY_TASK.defaultModel, 'auxiliary')
  assert.equal(CODEREF_AUXILIARY_TASK.defaultEffort, 'inherit')
  assert.match(CODEREF_AUXILIARY_TASK.label, /CodeRef/)
  assert.equal(AUXILIARY_RESOLVE_TIMEOUT_MS, 8000)
})

await check('本地偏好已彻底移除：不再导出任何偏好读写/校验函数', () => {
  for (const name of ['llmPreferencePath', 'readLlmPreference', 'writeLlmPreference', 'validateLlmChoice']) {
    assert.equal(name in llmModel, false, `${name} 不应再导出`)
  }
})

// ── bindCoderefAuxiliary ──────────────────────────────────────────────────

await check('bindCoderefAuxiliary：有 auxiliaryModel 服务 → 调宿主 constructor.bindSlot(ctx, task, "bundle") 并返回 slot', () => {
  const calls = []
  class FakeAuxiliaryModel {
    static bindSlot(...args) {
      calls.push(args)
      return { resolve: async () => ({ route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }) }
    }
  }
  const svc = new FakeAuxiliaryModel()
  const ctx = fakeCtx({ auxiliaryModel: svc })
  const slot = bindCoderefAuxiliary(ctx)
  assert.equal(calls.length, 1)
  const [passedCtx, task, page] = calls[0]
  assert.equal(passedCtx, ctx)
  assert.deepEqual(task, {
    id: 'coderef',
    label: 'CodeRef：梦 / Wiki / 人话报告等',
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
  })
  assert.equal(page, 'bundle')
  assert.equal(typeof slot.resolve, 'function')
})

await check('bindCoderefAuxiliary：无服务 / ctx 空 / 服务无 bindSlot / bindSlot 非函数 → null', () => {
  assert.equal(bindCoderefAuxiliary(fakeCtx({})), null)
  assert.equal(bindCoderefAuxiliary(null), null)
  assert.equal(bindCoderefAuxiliary(undefined), null)
  // 普通对象服务（constructor 是 Object，没有静态 bindSlot）
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: { resolve: async () => ({}) } })), null)
  // 无原型对象（constructor 缺失）
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: Object.create(null) })), null)
  // 类上 bindSlot 不是函数
  class NotAFunction {
    static bindSlot = 'nope'
  }
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: new NotAFunction() })), null)
})

await check('bindCoderefAuxiliary：宿主 bindSlot 抛错 → null（不抛）', () => {
  class Throwing {
    static bindSlot() {
      throw new Error('AUXILIARY_TASK_CONFLICT')
    }
  }
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: new Throwing() })), null)
})

await check('bindCoderefAuxiliary：bindSlot 返回值没有 resolve → null（退化）', () => {
  class BadReturn {
    static bindSlot() {
      return { nope: true }
    }
  }
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: new BadReturn() })), null)
  class NullReturn {
    static bindSlot() {
      return null
    }
  }
  assert.equal(bindCoderefAuxiliary(fakeCtx({ auxiliaryModel: new NullReturn() })), null)
})

// ── resolveLlmPlan / buildLlmEnv（纯函数）────────────────────────────────

await check('resolveLlmPlan：目标在支持表 → ok + spec', () => {
  const plan = resolveLlmPlan({ provider: 'opencode-go', model: ' deepseek-v4.1-flash ', reasoningEffort: 'high' })
  assert.equal(plan.kind, 'ok')
  assert.deepEqual(plan.target, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(plan.spec.baseUrl, OPENCODE_BASE)
  assert.equal(plan.warning, undefined)
})

await check('resolveLlmPlan：不支持的 provider → unsupported + warning（不悄悄改选）', () => {
  const p1 = resolveLlmPlan({ provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(p1.kind, 'unsupported')
  assert.deepEqual(p1.target, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.match(p1.warning, /deepseek/)
  assert.match(p1.warning, /opencode-go/)
  assert.equal(resolveLlmPlan({ provider: 'openai', model: 'gpt-x' }).kind, 'unsupported')
})

await check('resolveLlmPlan：空目标 / 缺字段 → none', () => {
  assert.deepEqual(resolveLlmPlan(null), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan(undefined), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan({}), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan({ provider: 'opencode-go', model: '  ' }), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan('opencode-go/deepseek-v4.1-flash'), { kind: 'none' })
  assert.deepEqual(resolveLlmPlan(['opencode-go']), { kind: 'none' })
})

await check('resolveLlmPlan：deepseek-official / sensenova / -vision → ok；deepseek-account → unsupported 且给可执行提示', () => {
  const ds = resolveLlmPlan({ provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(ds.kind, 'ok')
  assert.equal(ds.spec.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(ds.spec.apiKeyRefs[0], 'CODEREF_API_KEY')
  const sn = resolveLlmPlan({ provider: 'sensenova', model: 'sensenova-6.9-flash' })
  assert.equal(sn.kind, 'ok')
  assert.equal(sn.spec.baseUrl, 'https://token.sensenova.cn/v1')
  const vis = resolveLlmPlan({ provider: 'deepseek-official-vision', model: 'deepseek-v4.1-flash' })
  assert.equal(vis.kind, 'ok')
  assert.equal(vis.target.provider, 'deepseek-official-vision')
  const acct = resolveLlmPlan({ provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(acct.kind, 'unsupported')
  assert.match(acct.warning, /DeepSeek 账号/)
  assert.match(acct.warning, /x-dsh-auth-token/)
  assert.match(acct.warning, /deepseek-official/)
})

await check('buildLlmEnv：有凭据 → openai + baseUrl + model + key', () => {
  const plan = resolveLlmPlan({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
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
  const plan = resolveLlmPlan({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(buildLlmEnv({ plan, credentialValue: '' }), null)
  assert.equal(buildLlmEnv({ plan, credentialValue: '   ' }), null)
  assert.equal(buildLlmEnv({ plan, credentialValue: null }), null)
  assert.equal(buildLlmEnv({ plan: { kind: 'none' }, credentialValue: SECRET }), null)
  assert.equal(buildLlmEnv({ plan: { kind: 'unsupported', target: { provider: 'deepseek', model: 'x' } }, credentialValue: SECRET }), null)
  assert.equal(buildLlmEnv({}), null)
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

// ── resolveLlmForHost ─────────────────────────────────────────────────────

await check('resolveLlmForHost：slot 解析到 opencode-go + 凭据可取 → env 正确、source=auxiliary、view 无 key', async () => {
  const resolvedRefs = []
  const seen = []
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    credentials: {
      async resolve(ref) {
        resolvedRefs.push(ref)
        return { value: SECRET, source: 'dsh-store' }
      },
    },
  })
  const slot = {
    async resolve(primary, signal) {
      seen.push({ primary, signal })
      return { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, requestedEffort: 'medium' }
    },
  }
  const res = await resolveLlmForHost({ ctx, slot })
  // primary 取自宿主当前主模型，signal 是带超时的 AbortSignal
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].primary, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.ok(seen[0].signal instanceof AbortSignal)
  assert.equal(seen[0].signal.aborted, false)
  // 凭据按支持表的 apiKeyRef 解析
  assert.deepEqual(resolvedRefs, ['OPENCODE_GO_API_KEY'])
  assert.deepEqual(res.env, {
    CODEREF_MODEL: 'deepseek-v4.1-flash',
    CODEREF_PROVIDER: 'openai',
    CODEREF_BASE_URL: OPENCODE_BASE,
    CODEREF_API_KEY: SECRET,
  })
  assert.deepEqual(res.view.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(res.view.preference, null)
  assert.deepEqual(res.view.effective, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    baseUrl: OPENCODE_BASE,
    source: 'auxiliary',
  })
  assert.deepEqual(res.options, [])
  assert.equal('warning' in res, false)
  // 凭据值绝不能出现在 view / options 的任何序列化形态里
  const exposed = JSON.stringify({ view: res.view, options: res.options, warning: res.warning ?? null })
  assert.equal(exposed.includes(SECRET), false)
  assert.equal(exposed.includes('CODEREF_API_KEY'), false)
  // 不再有本地偏好：序列化后的 view 里 preference 恒为 null
  assert.match(exposed, /"preference":null/)
})

await check('resolveLlmForHost：slot 解析到不支持的 provider → env null、source=env-fallback + warning、dshCurrent 保留目标', async () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
    credentials: { async resolve() { return SECRET } },
  })
  const slot = { async resolve() { return { route: { provider: 'deepseek', model: 'deepseek-chat' } } } }
  const res = await resolveLlmForHost({ ctx, slot })
  assert.equal(res.env, null)
  assert.equal(res.view.effective.source, 'env-fallback')
  assert.match(res.view.effective.warning, /deepseek/)
  // 即使主模型是受支持的 opencode-go，也不偷换：用户/宿主明确给的是 deepseek
  assert.deepEqual(res.view.dshCurrent, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(JSON.stringify(res.view).includes(SECRET), false)
})

await check('resolveLlmForHost：slot.resolve 抛错 → env null + warning（不抛）', async () => {
  const prev = snapshotEnv(['CODEREF_MODEL', 'CODEREF_PROVIDER', 'CODEREF_BASE_URL'])
  try {
    delete process.env.CODEREF_MODEL
    delete process.env.CODEREF_PROVIDER
    delete process.env.CODEREF_BASE_URL
    const ctx = fakeCtx({
      agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
      credentials: { async resolve() { return SECRET } },
    })
    const slot = { async resolve() { throw new Error('AUXILIARY_MODEL_UNAVAILABLE') } }
    const res = await resolveLlmForHost({ ctx, slot })
    assert.equal(res.env, null)
    assert.equal(res.view.dshCurrent, null)
    assert.equal(res.view.preference, null)
    assert.equal(res.view.effective.source, 'env-fallback')
    assert.match(res.view.effective.warning, /AUXILIARY_MODEL_UNAVAILABLE/)
    assert.equal(JSON.stringify(res.view).includes(SECRET), false)
  } finally {
    restoreEnv(prev)
  }
})

await check('resolveLlmForHost：slot 返回空路由 → env null + warning', async () => {
  const ctx = fakeCtx({ credentials: { async resolve() { return SECRET } } })
  const slot = { async resolve() { return {} } }
  const res = await resolveLlmForHost({ ctx, slot })
  assert.equal(res.env, null)
  assert.equal(res.view.dshCurrent, null)
  assert.equal(res.view.effective.source, 'env-fallback')
  assert.match(res.view.effective.warning, /路由/)
})

await check('resolveLlmForHost：无 slot（宿主没有 auxiliaryModel）→ env null + warning', async () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
    credentials: { async resolve() { return SECRET } },
  })
  const res = await resolveLlmForHost({ ctx })
  assert.equal(res.env, null)
  assert.equal(res.view.dshCurrent, null)
  assert.equal(res.view.effective.source, 'env-fallback')
  assert.match(res.view.effective.warning, /auxiliaryModel/)
})

await check('resolveLlmForHost：凭据解析为空 → env null、effective=env-fallback + warning', async () => {
  const prev = snapshotEnv(['CODEREF_MODEL', 'CODEREF_PROVIDER', 'CODEREF_BASE_URL'])
  try {
    process.env.CODEREF_MODEL = 'deepseek-v4-flash'
    process.env.CODEREF_PROVIDER = 'deepseek'
    delete process.env.CODEREF_BASE_URL
    const ctx = fakeCtx({
      credentials: { async resolve() { return undefined } },
    })
    const slot = { async resolve() { return { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } }
    const res = await resolveLlmForHost({ ctx, slot })
    assert.equal(res.env, null)
    assert.equal(res.view.effective.source, 'env-fallback')
    assert.equal(res.view.effective.model, 'deepseek-v4-flash')
    assert.equal(res.view.effective.provider, 'deepseek')
    assert.equal(res.view.effective.baseUrl, null)
    assert.match(res.view.effective.warning, /OPENCODE_GO_API_KEY/)
    // 辅助模型路由仍如实展示
    assert.deepEqual(res.view.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
    assert.equal(JSON.stringify(res.view).includes(SECRET), false)
  } finally {
    restoreEnv(prev)
  }
})

await check('resolveLlmForHost：deepseek-official 无 credentials 时回落 env CODEREF_API_KEY；sensenova-vision 走 credentials', async () => {
  const prev = snapshotEnv(['CODEREF_API_KEY'])
  try {
    process.env.CODEREF_API_KEY = SECRET
    const ctx = fakeCtx({ credentials: { async resolve() { return undefined } } })
    const slot = { async resolve() { return { route: { provider: 'deepseek-official', model: 'deepseek-flash' } } } }
    const res = await resolveLlmForHost({ ctx, slot })
    assert.deepEqual(res.env, {
      CODEREF_MODEL: 'deepseek-flash',
      CODEREF_PROVIDER: 'openai',
      CODEREF_BASE_URL: 'https://api.deepseek.com/v1',
      CODEREF_API_KEY: SECRET,
    })
    assert.equal(res.view.effective.source, 'auxiliary')
    assert.equal(res.view.effective.provider, 'deepseek-official')
    assert.equal(JSON.stringify({ view: res.view, options: res.options }).includes(SECRET), false)
  } finally {
    restoreEnv(prev)
  }

  const refs = []
  const ctx2 = fakeCtx({
    credentials: { async resolve(ref) { refs.push(ref); return ref === 'SENSENOVA_API_KEY' ? { value: SECRET } : undefined } },
  })
  const slot2 = { async resolve() { return { route: { provider: 'sensenova-vision', model: 'sensenova-6.9-flash' } } } }
  const res2 = await resolveLlmForHost({ ctx: ctx2, slot: slot2 })
  assert.deepEqual(refs, ['SENSENOVA_API_KEY'])
  assert.equal(res2.env.CODEREF_BASE_URL, 'https://token.sensenova.cn/v1')
  assert.equal(res2.env.CODEREF_MODEL, 'sensenova-6.9-flash')
  assert.equal(res2.view.effective.provider, 'sensenova-vision')
  assert.equal(res2.view.effective.source, 'auxiliary')
})

await check('resolveLlmForHost：credentials.resolve 抛错 / 无 credentials 服务 → env null 不抛 + warning', async () => {
  const slot = { async resolve() { return { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } } } }
  const throwing = fakeCtx({ credentials: { async resolve() { throw new Error('vault locked') } } })
  const r1 = await resolveLlmForHost({ ctx: throwing, slot })
  assert.equal(r1.env, null)
  assert.match(r1.view.effective.warning, /OPENCODE_GO_API_KEY/)

  const noCreds = fakeCtx({})
  const r2 = await resolveLlmForHost({ ctx: noCreds, slot })
  assert.equal(r2.env, null)
  assert.match(r2.view.effective.warning, /OPENCODE_GO_API_KEY/)
})

await check('resolveLlmForHost：无任何宿主服务（旧宿主/单测 fake ctx）→ env null 不抛，effective 回显 env', async () => {
  const prev = snapshotEnv(['CODEREF_MODEL', 'CODEREF_PROVIDER', 'CODEREF_BASE_URL'])
  try {
    delete process.env.CODEREF_MODEL
    delete process.env.CODEREF_PROVIDER
    delete process.env.CODEREF_BASE_URL
    const res = await resolveLlmForHost({ ctx: fakeCtx({}) })
    assert.equal(res.env, null)
    assert.equal(res.view.dshCurrent, null)
    assert.equal(res.view.preference, null)
    assert.equal(res.view.effective.provider, null)
    assert.equal(res.view.effective.model, null)
    assert.equal(res.view.effective.baseUrl, null)
    assert.equal(res.view.effective.source, 'env-fallback')
    assert.equal(typeof res.view.effective.warning, 'string')
    assert.deepEqual(res.options, [])
    // ctx=null 也不抛
    const r2 = await resolveLlmForHost({ ctx: null })
    assert.equal(r2.env, null)
    assert.equal(r2.view.dshCurrent, null)
    // 无参调用也不抛
    const r3 = await resolveLlmForHost()
    assert.equal(r3.env, null)
  } finally {
    restoreEnv(prev)
  }
})

await check('resolveLlmForHost：ctx.get 抛错（Cordis inject 门控）也不抛', async () => {
  const ctx = {
    get() { throw new Error("cannot get property 'llm' without inject") },
    reflect: { get() { throw new Error('nope') } },
  }
  const res = await resolveLlmForHost({ ctx })
  assert.equal(res.env, null)
  assert.deepEqual(res.options, [])
  assert.equal(res.view.effective.source, 'env-fallback')
})

await check('resolveLlmForHost：primary 取不到（currentSelection 缺失/抛错）仍能把 undefined 传给 slot 并解析成功', async () => {
  const seen = []
  const slot = {
    async resolve(primary) {
      seen.push(primary)
      return { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
    },
  }
  const ctxMissing = fakeCtx({ credentials: { async resolve() { return SECRET } } })
  const r1 = await resolveLlmForHost({ ctx: ctxMissing, slot })
  assert.deepEqual(seen[0], undefined)
  assert.equal(r1.env.CODEREF_MODEL, 'deepseek-v4.1-flash')

  const ctxThrowing = fakeCtx({
    agentDefaultModel: { currentSelection() { throw new Error('not ready') } },
    credentials: { async resolve() { return SECRET } },
  })
  const r2 = await resolveLlmForHost({ ctx: ctxThrowing, slot })
  assert.deepEqual(seen[1], undefined)
  assert.equal(r2.env.CODEREF_MODEL, 'deepseek-v4.1-flash')
})

await check('端到端：bindCoderefAuxiliary 的 slot 直接喂给 resolveLlmForHost → env + view 自洽', async () => {
  let receivedPrimary
  class FakeAuxiliaryModel {
    static bindSlot() {
      return {
        async resolve(primary) {
          receivedPrimary = primary
          return { route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
        },
      }
    }
  }
  const ctx = fakeCtx({
    auxiliaryModel: new FakeAuxiliaryModel(),
    agentDefaultModel: { currentSelection: async () => ({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }) },
    credentials: { async resolve() { return { value: ` ${SECRET} ` } } },
  })
  const slot = bindCoderefAuxiliary(ctx)
  assert.ok(slot)
  const res = await resolveLlmForHost({ ctx, slot })
  assert.deepEqual(receivedPrimary, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(res.env.CODEREF_MODEL, 'deepseek-v4.1-flash')
  assert.equal(res.env.CODEREF_API_KEY, SECRET, '凭据值两端空白被裁剪')
  assert.equal(res.view.effective.source, 'auxiliary')
  assert.deepEqual(res.view.dshCurrent, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.equal(JSON.stringify(res.view).includes(SECRET), false)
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

console.log(`\n${passed} checks passed`)
