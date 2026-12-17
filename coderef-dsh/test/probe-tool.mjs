/**
 * coderef_probe 工具面测试（3.2 + 3.3 节）。
 *
 * 不靠读声明自证：真的建链、真的走工厂的 call()、真的看拒绝理由。
 * 重点是两件容易假装做到的事：
 *   1. status 停在第四步时必须报出"还差三步"；
 *   2. advance 空证据必须拒，第 5-7 步只能显式带证据推进。
 */
import assert from 'node:assert/strict'

import { KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
import { createKernelTool } from '../src/tools/factory.js'
import {
  PROBE_ACTIONS, probeToolSpec, assertProbe, bindProbeChain, currentProbeChain,
} from '../src/tools/declarations/probe.js'
import { createProbeChain, PROBE_STAGES } from '../src/skill/probe.js'
import { createStageMachine } from '../src/skill/stages.js'

let pass = 0
/** @type {string[]} */
const failures = []

/** @param {string} label @param {() => any} fn */
async function check(label, fn) {
  try {
    await fn()
    pass += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    process.exitCode = 1
    failures.push(`${label}：${error?.message ?? error}`)
    console.log(`  NOT OK  ${label}`)
  }
}

const textOf = outcome => (Array.isArray(outcome?.content) ? outcome.content : [])
  .map(block => block?.text ?? '').join('\n')

/** 核验步只接受确定性 verdict；这里给真形状，不让假后端把推进测试挡在门外。 */
const kernelBackend = {
  available: true,
  async call(name, args) {
    if (name === 'coderef_verify_findings') {
      const findings = Array.isArray(args?.findings) ? args.findings : []
      return {
        ok: true,
        results: findings.map(() => ({
          verdict: 'confirmed',
          reason: '引用目标在改动文件里可以核对',
          evidence: { file: 'a.ts' },
        })),
      }
    }
    throw new Error(`测试后端不接受内核调用：${name}`)
  },
}

/** 每条用例一条干净链，证据不互相污染。 */
function freshChain() {
  return createProbeChain({
    stages: createStageMachine({ stages: PROBE_STAGES }),
    backend: kernelBackend,
    projectRoot: '/project',
  })
}

function makeTool(chain) {
  const spec = probeToolSpec({ backend: kernelBackend, projectRoot: '/project', probeChain: chain })
  return { spec, tool: createKernelTool(spec) }
}

/** 真走前三步，停在第四步 probe-verify。 */
async function driveToVerify(chain, session) {
  await chain.onChange({ type: 'pre-change', session, tool: 'write', paths: ['a.ts'] })
  await chain.onChange({ type: 'step', stage: 'probe-route', status: 'ok', session, summary: '只查改动附近' })
  await chain.onChange({ type: 'step', stage: 'probe-scan', status: 'ok', session, findings: [{ claim: 'a.ts 引用了 b.ts' }] })
  assert.equal(chain.status(session).stage, 'probe-verify', '夹具没停到第四步')
}

console.log('\n# 1 声明结构：进注册表、三动作齐、schema 与断言齐备')

await check('KERNEL_TOOL_SPECS 实测 60 条，coderef_probe 只出现一次', () => {
  // 55 条基线 + 能力对齐回补的 coderef_query / coderef_memory / coderef_dream。
  assert.equal(KERNEL_TOOL_SPECS.length, 60, '业务画布 + 架构身份入口加入后应为 60')
  const specs = KERNEL_TOOL_SPECS.map(build => build({ backend: kernelBackend, projectRoot: '/project' }))
  const named = specs.filter(spec => spec.name === 'coderef_probe')
  assert.equal(named.length, 1, '注册表里必须恰好一条 probe 声明')
  assert.equal(named[0].kernelTool, 'coderef_probe')
  assert.equal(typeof named[0].assert, 'function')
  assert.equal(typeof named[0].render, 'function')
  assert.equal(typeof named[0].ctx.backend.call, 'function')
})

await check('三个 action 都在 enum 里，required 不静默填空', () => {
  assert.deepEqual([...PROBE_ACTIONS], ['status', 'advance', 'transition_l2'])
  const { spec } = makeTool(freshChain())
  assert.deepEqual(spec.parameters.properties.action.enum, [...PROBE_ACTIONS])
  assert.equal(spec.parameters.additionalProperties, false)
  assert.deepEqual(spec.parameters.required, ['action'])
  assert.throws(() => spec.buildArgs({}, { projectRoot: '/project' }), /coderef_probe: action/)
  for (const action of PROBE_ACTIONS) {
    const mapped = spec.buildArgs({ action, session: 's1', evidence: 'e', reason: 'r' }, { projectRoot: '/project' })
    assert.equal(mapped.action, action)
    assert.equal(mapped.session, 's1')
  }
})

await check('内容断言拒绝空壳与"已推进但没证据"', () => {
  for (const junk of [null, undefined, {}, [], 'x', { ok: true }]) {
    assert.equal(assertProbe(junk).ok, false, `${JSON.stringify(junk)} 不该被判通过`)
  }
  const fake = {
    ok: true, action: 'advance', stage: 'probe-guard', stepsCompleted: 4,
    stepsTotal: 7, missing: [], advanced: true, allowed: false, summary: '已推进',
  }
  assert.equal(assertProbe(fake).ok, false, '没有 evidence 却声称已推进必须判否')
  assert.equal(assertProbe({ ...fake, evidence: '比对结果：签名一致' }).ok, true)
})

console.log('\n# 2 status：停在第四步要说清还差哪三步')

await check('status 报出当前步、3/7 进度与之后缺的三步', async () => {
  const chain = freshChain()
  const session = 'status-4'
  await driveToVerify(chain, session)
  const { spec, tool } = makeTool(chain)
  // 直接看后端返回体，确认 missing 不是只在渲染文案里凑出来的。
  const raw = await spec.ctx.backend.call('coderef_probe', { action: 'status', session })
  assert.equal(raw.ok, true)
  assert.equal(raw.stage, 'probe-verify')
  assert.equal(raw.stepsCompleted, 3)
  assert.equal(raw.stepsTotal, 7)
  assert.deepEqual(raw.missing, ['变更防护', '降噪', '登记/升级'])
  const outcome = await tool.call({ action: 'status', session })
  assert.equal(outcome.isError, false)
  const text = textOf(outcome)
  assert.match(text, /确定性核验/)
  assert.match(text, /3\/7/)
  assert.match(text, /还差 3 步/)
  for (const title of ['变更防护', '降噪', '登记/升级']) assert.ok(text.includes(title), `渲染漏了 ${title}`)
  assert.match(text, /登记在这步|后面还剩三件/, '给人看的提示要说清还得登记结果，不暴露工具名')
  assert.doesNotMatch(text, /action=advance|coderef_probe 的/, '人话提示不暴露工具名和字段名')
  assert.equal(chain.status(session).stage, 'probe-verify', 'status 不能偷偷推进')
})

console.log('\n# 3 advance：空证据拒绝，第 5-7 步只显式带证据推进')

await check('核验步没有 findings 时，一句空话不能伪造确定性结论', async () => {
  const chain = freshChain()
  const session = 'verify-no-findings'
  await chain.onChange({ type: 'pre-change', session, tool: 'write', paths: ['a.ts'] })
  await chain.onChange({ type: 'step', stage: 'probe-route', status: 'ok', session, summary: '只查改动附近' })
  // 探查步只留了摘要，没有 findings：核验没有可核对象。
  await chain.onChange({ type: 'step', stage: 'probe-scan', status: 'ok', session, summary: '翻了一遍' })
  assert.equal(chain.status(session).stage, 'probe-verify')
  const { tool } = makeTool(chain)
  const outcome = await tool.call({ action: 'advance', session, evidence: '我看过了，没问题' })
  assert.equal(outcome.isError, true, '没有 findings 却被一句空话放行')
  assert.match(textOf(outcome), /findings/)
  assert.equal(chain.status(session).stage, 'probe-verify')
})

await check('advance 空证据/空白证据一律拒绝且阶段不动', async () => {
  const chain = freshChain()
  const session = 'advance-empty'
  await driveToVerify(chain, session)
  const { tool } = makeTool(chain)
  for (const evidence of [undefined, '', '   ']) {
    const outcome = await tool.call({ action: 'advance', session, ...(evidence === undefined ? {} : { evidence }) })
    assert.equal(outcome.isError, true, `evidence=${JSON.stringify(evidence)} 竟然被接受`)
    assert.match(textOf(outcome), /空证据/)
    assert.equal(chain.status(session).stage, 'probe-verify', '空证据竟然推进了')
  }
})

await check('带证据才推当前步，5-7 步按序前进且不跳级', async () => {
  const chain = freshChain()
  const session = 'advance-explicit'
  await driveToVerify(chain, session)
  const { tool } = makeTool(chain)
  // 第 4 步：链里已有真 findings 时，非空的文字证据也能触发真核验；
  // 但核验结论只能来自 coderef_verify_findings，不是来自这句话本身。
  const textOnly = await tool.call({ action: 'advance', session, evidence: '按已登记的 findings 核验' })
  assert.equal(textOnly.isError, false, textOf(textOnly))
  assert.equal(chain.status(session).stage, 'probe-guard', '第 4 步应推进到第 5 步')

  // 第 5-7 步：每步都必须显式给证据，不能靠"调了 coderef_probe"自动算一步。
  const steps = [
    { stage: 'probe-guard', evidence: '变更防护比对结果：能力签名一致' },
    { stage: 'probe-denoise', evidence: '白名单条目：a.ts/rule-x 已登记' },
    { stage: 'probe-register', evidence: '登记内容：本次结论已入台账' },
  ]
  for (const { stage, evidence } of steps) {
    assert.equal(chain.status(session).stage, stage)
    const empty = await tool.call({ action: 'advance', session })
    assert.equal(empty.isError, true, `${stage} 空证据竟然被接受`)
    assert.equal(chain.status(session).stage, stage)
    const passed = await tool.call({ action: 'advance', session, evidence })
    assert.equal(passed.isError, false, `${stage} 带证据仍被拒：${textOf(passed)}`)
  }
  assert.equal(chain.status(session).complete, true, '七步带证据走完应闭环')
  assert.equal(chain.status(session).allowed, true)
})

console.log('\n# 4 transition_l2：只登记存量结构问题')

await check('空理由与非结构问题拒绝，结构问题原样登记', async () => {
  const chain = freshChain()
  const session = 'l2'
  await driveToVerify(chain, session)
  const { tool } = makeTool(chain)
  const empty = await tool.call({ action: 'transition_l2', session })
  assert.equal(empty.isError, true)
  assert.match(textOf(empty), /理由/)
  const small = await tool.call({ action: 'transition_l2', session, reason: '这次改动引入的小问题' })
  assert.equal(small.isError, true)
  assert.match(textOf(small), /不是存量结构问题/)
  const big = await tool.call({ action: 'transition_l2', session, reason: '存量结构问题：两个模块重复且孪生' })
  assert.equal(big.isError, false, textOf(big))
  assert.match(textOf(big), /已登记升级 L2/)
  assert.equal(chain.status(session).l2Transitions.length, 1)
})

console.log('\n# 5 绑定钩子：宿主晚绑定后工具问的是同一条链')

await check('bindProbeChain 可把宿主链交给未绑定时构建的工具', async () => {
  const chain = freshChain()
  const session = 'bind'
  const spec = probeToolSpec({ backend: kernelBackend, projectRoot: '/project' })
  const tool = createKernelTool(spec)
  assert.equal(currentProbeChain(), null, '本用例开始前不应残留绑定')
  bindProbeChain(chain)
  try {
    assert.equal(currentProbeChain(), chain)
    await driveToVerify(chain, session)
    const outcome = await tool.call({ action: 'status', session })
    assert.equal(outcome.isError, false, textOf(outcome))
    assert.match(textOf(outcome), /确定性核验/)
  } finally {
    bindProbeChain(null)
  }
})

if (failures.length > 0) {
  console.log(`\n合计：通过 ${pass} 项，失败 ${failures.length} 项`)
  for (const line of failures) console.log(`  FAIL ${line}`)
} else {
  console.log(`\n合计：通过 ${pass} 项，失败 0 项`)
  console.log(`\n${pass} checks passed`)
}
