/**
 * L1 probe 链 / L3 asset 链的机制测试，零依赖。
 *
 * 关注点不是「调用了哪些工具」，而是「什么被拒绝」：改码前没走完链要拒绝，
 * unverifiable 要拒绝，静默空要拒绝，采用数不够要拒绝，AI 不许有改源码的出口。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createStageMachine } from '../src/skill/stages.js'
import { createProbeChain, PROBE_STAGES } from '../src/skill/probe.js'
import * as probeModule from '../src/skill/probe.js'
import * as assetModule from '../src/skill/asset.js'

const { createAssetChain, ASSET_STAGES } = assetModule

let passed = 0
const check = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    console.error(`FAIL  ${label}\n${error?.stack ?? error}`)
    process.exitCode = 1
  }
}

const silent = { debug() {}, info() {}, warn() {} }

/**
 * @param {{ verdict?: string, results?: any, throwOnCall?: boolean }} [options]
 */
function fakeBackend(options = {}) {
  const calls = []
  return {
    calls,
    set verdict(value) { options.verdict = value },
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      assert.equal(name, 'coderef_verify_findings')
      if (options.throwOnCall) throw new Error('内核不可用')
      if (options.results !== undefined) return options.results
      const verdict = options.verdict ?? 'confirmed'
      return {
        results: [{ verdict, reason: '引用目标经图谱核验', evidence: { graph: true } }],
        tally: { [verdict]: 1 },
        count: 1,
      }
    },
  }
}

/** @param {any} backend */
function makeProbe(backend, session = 's1') {
  const stages = createStageMachine({ stages: PROBE_STAGES })
  const chain = createProbeChain({ stages, backend, projectRoot: '/proj', log: silent })
  return { stages, chain, session }
}

/** 从「策略路由」开始把链推到「确定性核验」。 */
async function reachVerify(chain, session, extra = {}) {
  await chain.onChange({ type: 'pre-edit', sessionId: session, file: 'src/a.js' })
  await chain.onChange({ ...extra, stage: 'probe-route', sessionId: session, status: 'ok', strategy: 'incremental', scope: 'src/a.js' })
  await chain.onChange({ ...extra, stage: 'probe-scan', sessionId: session, status: 'ok', findings: [{ title: 'f1' }] })
}

/** 走完整条链。 */
async function completeProbe(chain, session, backend) {
  await reachVerify(chain, session)
  await chain.onChange({ stage: 'probe-verify', sessionId: session, findings: [{ title: 'f1' }] })
  await chain.onChange({ stage: 'probe-guard', sessionId: session, status: 'ok', report: '能力签名无退化' })
  await chain.onChange({ stage: 'probe-denoise', sessionId: session, status: 'ok', whitelist: ['fp-1'] })
  await chain.onChange({ stage: 'probe-register', sessionId: session, status: 'ok', summary: '小问题已登记闭环' })
  return backend
}

const validAsset = (sessionId = 'a1', extra = {}) => ({
  sessionId,
  canonical: 'authentication-service',
  aliases: ['auth_service', 'auth-svc'],
  workflows: ['checkout', 'login', 'admin'],
  evidence: [{ type: 'call', tool: 'coderef_flow_verify' }, { contract: 'auth.verify(token)' }],
  gaps: [{ kind: 'missing-entry', symbol: 'auth.verify' }],
  entryPoints: ['auth.verify'],
  steps: ['人确认后再决定是否复刻'],
  ...extra,
})

console.log('\n# probe · L1 变更驱动链')

await check('1. 改码前事件触发 probe 要求（并启动第一阶段）', async () => {
  const { chain, stages, session } = makeProbe(fakeBackend())
  const result = await chain.onChange({ type: 'pre-edit', sessionId: session, file: 'src/a.js' })
  assert.equal(result.required, true)
  assert.equal(result.allowed, false)
  assert.equal(result.triggered, true)
  assert.match(result.reason, /探查链/)
  assert.equal(stages.current(session), 'probe-route', '触发后应进入路由阶段')
})

await check('2. 探查链未走完 → 返回拒绝理由', async () => {
  const { chain, session } = makeProbe(fakeBackend())
  const first = await chain.onChange({ type: 'pre-edit', sessionId: session, file: 'src/a.js' })
  assert.equal(first.allowed, false)
  assert.match(first.reason, /尚缺/)

  await chain.onChange({ stage: 'probe-route', sessionId: session, status: 'ok', strategy: 'incremental', scope: 'src/a.js' })
  await chain.onChange({ stage: 'probe-scan', sessionId: session, status: 'ok', findings: [{ title: 'f1' }] })
  const mid = await chain.onChange({ type: 'before-code-change', sessionId: session })
  assert.equal(mid.required, true)
  assert.equal(mid.allowed, false)
  assert.match(mid.reason, /确定性核验|降噪|登记/)
})

await check('3. unverifiable verdict 不算通过（partially_confirmed 同样不算）', async () => {
  const backend = fakeBackend({ verdict: 'unverifiable' })
  const { chain, stages, session } = makeProbe(backend)
  await reachVerify(chain, session)
  const refused = await chain.onChange({ stage: 'probe-verify', sessionId: session, findings: [{ title: 'f1' }] })
  assert.equal(refused.allowed, false)
  assert.match(refused.reason, /unverifiable|无法核验/)
  assert.equal(stages.current(session), 'probe-verify', '核验没过不许推进')
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].args.background, false)

  backend.verdict = 'partially_confirmed'
  const refusedAgain = await chain.onChange({ stage: 'probe-verify', sessionId: session, findings: [{ title: 'f1' }] })
  assert.equal(refusedAgain.allowed, false)

  backend.verdict = 'confirmed'
  const passedStep = await chain.onChange({ stage: 'probe-verify', sessionId: session, findings: [{ title: 'f1' }] })
  assert.equal(passedStep.advanced, true)
  assert.equal(stages.current(session), 'probe-guard')
})

await check('4. 静默空（无 status / 0 / 空）不算通过', async () => {
  const { chain, stages, session } = makeProbe(fakeBackend())
  await chain.onChange({ type: 'pre-edit', sessionId: session, file: 'src/a.js' })

  const noStatus = await chain.onChange({ stage: 'probe-route', sessionId: session, findings: [] })
  assert.equal(noStatus.allowed, false)
  assert.match(noStatus.reason, /status|静默空/)
  assert.equal(stages.current(session), 'probe-route')

  const zero = await chain.onChange({ stage: 'probe-route', sessionId: session, status: 'ok', count: 0 })
  assert.equal(zero.allowed, false)
  assert.match(zero.reason, /静默空/)
  assert.match(zero.reason, /count=0/)

  const ok = await chain.onChange({ stage: 'probe-route', sessionId: session, status: 'ok', strategy: 'incremental', scope: 'src/a.js' })
  assert.equal(ok.advanced, true)
  const emptyFindings = await chain.onChange({ stage: 'probe-scan', sessionId: session, status: 'ok', findings: [] })
  assert.equal(emptyFindings.allowed, false)
  assert.equal(stages.current(session), 'probe-scan')
})

await check('5. transitionToL2 只在存量结构问题时触发，并记下 reason', async () => {
  const { chain, session } = makeProbe(fakeBackend())
  const no = chain.transitionToL2('本次改动引入一个空指针', session)
  assert.equal(no.transitioned, false)
  assert.equal(chain.status(session).l2Transitions.length, 0)

  const reason = '存量重复结构：三处同款 parser，非本次引入'
  const yes = chain.transitionToL2(reason, session)
  assert.equal(yes.transitioned, true)
  assert.equal(yes.target, 'L2')
  assert.equal(yes.reason, reason)
  assert.equal(chain.status(session).l2Transitions[0].reason, reason)
  assert.equal(chain.transitionToL2('   ', session).transitioned, false)
})

await check('6. 复用同一个 stages 实例（位置来自传入的阶段机）', async () => {
  const { chain, stages, session } = makeProbe(fakeBackend())
  assert.equal(chain.stages, stages, '不得新建第二套状态容器')
  await completeProbe(chain, session, chain)
  assert.equal(stages.current(session), 'probe-register')
  const snapshot = chain.status(session)
  assert.equal(snapshot.position.stageId, stages.position(session).stageId)
  assert.equal(snapshot.complete, true)
  assert.match(snapshot.summary, /登记\/升级/)
  const after = await chain.onChange({ type: 'pre-edit', sessionId: session })
  assert.equal(after.allowed, true)
})

console.log('\n# asset · L3 资产沉淀链')

await check('7. 采用数 <2 → 拒绝，理由含具体数字', async () => {
  const chain = createAssetChain({ stages: createStageMachine({ stages: ASSET_STAGES }), backend: fakeBackend(), projectRoot: '/proj', log: silent })
  const result = chain.assess({ ...validAsset(), workflows: ['checkout'] })
  assert.equal(result.accepted, false)
  assert.match(result.reason, /采用数 1 < 门槛 2/)
  assert.match(result.reason, /还差 1 个 workflow/)
  assert.equal(result.workflows, 1)
  assert.equal(result.threshold, 2)
})

await check('8. evidence 缺失 → 拒绝', async () => {
  const chain = createAssetChain({ stages: createStageMachine({ stages: ASSET_STAGES }), backend: fakeBackend(), projectRoot: '/proj', log: silent })
  const missing = chain.assess({ canonical: 'x-service', workflows: ['a', 'b'] })
  assert.equal(missing.accepted, false)
  assert.match(missing.reason, /evidence 缺失/)
  assert.match(missing.reason, /收到 0 条/)

  const empty = chain.assess({ canonical: 'x-service', workflows: ['a', 'b'], evidence: [] })
  assert.equal(empty.accepted, false)
  assert.match(empty.reason, /evidence 缺失/)

  const useless = chain.assess({ canonical: 'x-service', workflows: ['a', 'b'], evidence: [{}] })
  assert.equal(useless.accepted, false)
  assert.match(useless.reason, /0 条含调用\/契约字段/)
})

await check('9. normalize 只给建议不改数据', async () => {
  const stages = createStageMachine({ stages: ASSET_STAGES })
  const backend = fakeBackend()
  const chain = createAssetChain({ stages, backend, projectRoot: '/proj', log: silent })
  assert.equal(chain.assess(validAsset()).accepted, true)
  const before = chain.status().knownNames

  const byAlias = chain.normalize('auth-svc')
  assert.equal(byAlias.canonical, 'authentication-service')
  assert.equal(byAlias.action, 'suggest')
  assert.equal(byAlias.changed, false)
  assert.equal(byAlias.executed, false)
  assert.equal(byAlias.requiresHuman, true)

  const byDrift = chain.normalize('Authentication_Service')
  assert.equal(byDrift.canonical, 'authentication-service')
  assert.equal(byDrift.changed, false)

  assert.deepEqual(chain.status().knownNames, before, '归一不得改写已登记名字')
  assert.equal(backend.calls.length, 0, '不得借 backend 执行 registry 写动作')
})

await check('10. replicate 只返回缺口报告，不含 apply 动作', async () => {
  const chain = createAssetChain({ stages: createStageMachine({ stages: ASSET_STAGES }), backend: fakeBackend(), projectRoot: '/proj', log: silent })
  chain.assess(validAsset())
  const report = chain.replicate('authentication-service')
  assert.equal(report.kind, 'audit')
  assert.equal(report.mode, 'audit-only')
  assert.equal(report.mutatesTargetSource, false)
  assert.match(report.disclaimer, /未采用 ≠ 该采用/)
  assert.deepEqual(report.gaps, [{ kind: 'missing-entry', symbol: 'auth.verify' }])
  assert.equal(report.apply, undefined)
  assert.equal(Object.keys(report).some(key => /apply|commit|write|overwrite/i.test(key)), false)

  const unknown = chain.replicate('never-seen')
  assert.equal(unknown.found, false)
  assert.equal(unknown.mutatesTargetSource, false)
  assert.match(unknown.reason, /审计输出/)
})

await check('11. 不存在任何写源码的 API', async () => {
  const exportedFunctions = Object.entries(assetModule).filter(([, value]) => typeof value === 'function').map(([name]) => name)
  assert.deepEqual(exportedFunctions, ['assetNote', 'createAssetChain'], '只多一个渲染人话的出口，不许有多余函数')
  const chain = createAssetChain({ stages: createStageMachine({ stages: ASSET_STAGES }), backend: fakeBackend(), projectRoot: '/proj', log: silent })
  const chainFunctions = Object.entries(chain).filter(([, value]) => typeof value === 'function').map(([name]) => name)
  assert.deepEqual(chainFunctions, ['assess', 'normalize', 'replicate', 'status'])
  for (const name of [...exportedFunctions, ...chainFunctions]) {
    assert.doesNotMatch(name, /apply|commit|write|save|persist|overwrite/i, `发现写通道：${name}`)
  }
  const source = readFileSync(new URL('../src/skill/asset.js', import.meta.url), 'utf8')
  assert.equal(source.includes('replicate_apply'), false, '不得调用 replicate_apply')
  assert.equal(source.includes('backend.call'), false, '不得借 backend 写目标项目')
})

await check('12. asset 复用同一个 stages 实例', async () => {
  const stages = createStageMachine({ stages: ASSET_STAGES })
  const chain = createAssetChain({ stages, backend: fakeBackend(), projectRoot: '/proj', log: silent })
  assert.equal(chain.stages, stages)
  assert.equal(stages.current('a1'), 'asset-identify')
  const result = chain.assess(validAsset())
  assert.equal(result.accepted, true)
  assert.equal(stages.current('a1'), 'asset-review', '过门槛后只推进到确认阶段')
  assert.equal(chain.status('a1').position.stageId, stages.position('a1').stageId)
  assert.match(chain.status('a1').summary, /确认/)
})

await check('13. probeNote 说人话：不出现阶段 id / 未闭环，且给一个能做的动作', async () => {
  const { chain, session } = makeProbe(fakeBackend())
  const note = probeModule.probeNote(chain.status(session))
  assert.match(note, /^\[摸底\] /)
  assert.match(note, /一步都还没做/)
  assert.match(note, /要我带着往下走吗/, '要说清现在能做什么')
  assert.doesNotMatch(note, /probe-trigger|probe-|未闭环|探查链|0\/7|探查/, '注入里不留内部标识和「未闭环」这种转述')
  await completeProbe(chain, session, fakeBackend())
  const done = probeModule.probeNote(chain.status(session))
  assert.match(done, /都看完了，可以动手了/)
  assert.doesNotMatch(done, /未闭环|\d\/7/)
})

await check('14. assetNote 说人话：没登记时说缺清单并给出动作', async () => {
  const stages = createStageMachine({ stages: ASSET_STAGES })
  const chain = createAssetChain({ stages, backend: fakeBackend(), projectRoot: '/proj', log: silent })
  const empty = assetModule.assetNote(chain.status('a0'))
  assert.match(empty, /^\[好设计\] /)
  assert.match(empty, /还没有记下一条/)
  assert.match(empty, /要我梳理一遍/, '要给出人能做的动作')
  assert.doesNotMatch(empty, /资产链|未登记设计|asset-/, '注入里不留内部标识')
})

await check('15. assetNote 有登记时说到「现在轮到谁做事」', async () => {
  const stages = createStageMachine({ stages: ASSET_STAGES })
  const chain = createAssetChain({ stages, backend: fakeBackend(), projectRoot: '/proj', log: silent })
  chain.assess(validAsset('a1'))
  const note = assetModule.assetNote(chain.status('a1'))
  assert.match(note, /已经记下 1 条/)
  assert.match(note, /由你点头定下哪条真值得留/, '阶段 id 要翻成动作，不能漏 asset-review')
  assert.doesNotMatch(note, /asset-review/)
})

await check('16. 宿主真实事件形状（只有 paths，没有 findings）也必须启动第一阶段', async () => {
  // 这是 src/index.js 实际喂给 onChange 的形状：一次成功落盘的写操作，
  // 只有 tool 与 paths，没有 status / findings / file。
  // 之前 ARRAY_PAYLOAD 不认 paths，宿主每喂一次都被判「静默空」，
  // 于是 onChange 接上了、链却一步没动——「有代码但没生效」。
  const { chain, stages, session } = makeProbe(fakeBackend())
  const result = await chain.onChange({ type: 'pre-change', session, tool: 'write', paths: ['src/a.js'] })
  assert.equal(result.triggered, true, 'paths 就是「这次要改什么」的证据，不能被判成静默空')
  assert.equal(stages.current(session), 'probe-route')
  assert.equal(chain.status(session).stepsCompleted, 1)
})

await check('17. 停在中途时，注入说清「做什么才会前进」且不谎称已接通', async () => {
  const { chain, session } = makeProbe(fakeBackend())
  await chain.onChange({ type: 'pre-change', session, paths: ['src/a.js'] })
  const note = probeModule.probeNote(chain.status(session))
  assert.match(note, /已经做完 1 步/)
  assert.match(note, /审计策略/, '要说清下一步靠什么，而不是只说「还没走完」')
  assert.match(note, /不会自己往前走|登记进来/, '第 2 步之后确实不会自己走，不能暗示它会自动完成')
  assert.doesNotMatch(note, /probe-|未闭环|探查|定时|coderef_probe|action=advance/, '注入里不留工具名/字段名，也不暗示它会自己走')
})

await check('18. assetNote 在「确认」这一步说清是人点头才会前进，并承认入口未接', async () => {
  const stages = createStageMachine({ stages: ASSET_STAGES })
  const chain = createAssetChain({ stages, backend: fakeBackend(), projectRoot: '/proj', log: silent })
  chain.assess(validAsset('a1'))
  const note = assetModule.assetNote(chain.status('a1'))
  assert.match(note, /人确认才会往下走/, '要说清下一步靠人的确认，而不是一句「要往下走吗」')
  assert.match(note, /确认入口还没接/, '确认闸没接就不能说「点头就前进」')
  assert.doesNotMatch(note, /asset-review|定时/)
})

console.log(`\n${passed} / 18 项通过`)
