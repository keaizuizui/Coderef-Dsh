/**
 * 探查链推进的真实场景验证（V1-V6）。
 *
 * 为什么要有这条：不能靠读代码断言「接线生效了」。
 * 12-08 那版只看代码写「这条通路还没接」（当时确实没接，判断是对的）；
 * 现在接上了，同样必须实测——否则「接线存在」和「接线生效」会被混为一谈。
 *
 * 本文件不起内核、不调真工具，直接喂 onChange 事件给真实阶段机，
 * 验证「链能不能按顺序前进」以及「什么情况下它必须拒绝前进」。
 */
import assert from 'node:assert/strict'

import { createProbeChain, PROBE_STAGES } from '../src/skill/probe.js'
import { createStageMachine } from '../src/skill/stages.js'

let pass = 0
/** @type {string[]} */
const failures = []

/**
 * @param {string} label
 * @param {() => any} fn
 */
function check(label, fn) {
  try {
    fn()
    pass += 1
  } catch (error) {
    process.exitCode = 1
    failures.push(`${label}：${error?.message ?? error}`)
  }
}

/** 造一个干净的链实例（每个用例独立，避免证据互相污染）。 */
function freshChain() {
  return createProbeChain({
    stages: createStageMachine({ stages: PROBE_STAGES }),
    projectRoot: () => '',
    log: { info() {}, warn() {}, debug() {} },
  })
}

console.log('\n# V1 step 只认当前阶段（不可跳级）')

check('当前不是那一步时，step 必须被拒且给出理由', async () => {
  const chain = freshChain()
  const before = chain.status('v1').position.stageId
  // 链刚建好，停在 probe-trigger；直接跑 scan 的步骤是跳级，必须被拒。
  const verdict = await chain.onChange({
    type: 'step',
    stage: 'probe-scan',
    status: 'ok',
    session: 'v1',
    tool: 'coderef_scan',
    summary: '扫了 113 个文件',
  })
  assert.equal(chain.status('v1').position.stageId, before, '跳级竟然成功了')
  assert.ok(verdict?.reason, '被拒时必须给出理由')
})

console.log('\n# V2 走完一步才能进下一步（顺序推进）')

check('变更触发 → 策略路由 → 增量探查', async () => {
  const chain = freshChain()
  const S = 'v2'
  // 第 1 步：一次真实写操作
  await chain.onChange({ type: 'pre-change', session: S, tool: 'write', paths: ['a.js'] })
  assert.equal(chain.status(S).position.stageId, 'probe-route', '写操作应把链推进一步')

  // 第 2 步：策略路由（当前阶段正好是它，允许推进）
  await chain.onChange({
    type: 'step', stage: 'probe-route', status: 'ok', session: S,
    tool: 'coderef_audit_advisor', summary: '决定只查改动附近',
  })
  assert.equal(chain.status(S).position.stageId, 'probe-scan', '路由步应能走掉')

  // 第 3 步：增量探查
  await chain.onChange({
    type: 'step', stage: 'probe-scan', status: 'ok', session: S,
    tool: 'coderef_scan', summary: '翻了一遍，看到 3 个问题',
  })
  assert.equal(chain.status(S).position.stageId, 'probe-verify', '探查步应能走掉')
})

console.log('\n# V3 空证据必须被拒（防止「调了个工具就算一步」）')

check('没有任何载荷的 step 不推进', async () => {
  const chain = freshChain()
  const S = 'v3'
  await chain.onChange({ type: 'pre-change', session: S, tool: 'write', paths: ['a.js'] })
  const before = chain.status(S).position.stageId
  // 只有 stage 和 status，没有 summary / findings / evidence 等任何载荷
  await chain.onChange({ type: 'step', stage: before, status: 'ok', session: S })
  assert.equal(chain.status(S).position.stageId, before, '空证据竟然推进了')
})

console.log('\n# V4 两个会话互不污染')

check('不同会话各自独立计数', async () => {
  const chain = freshChain()
  await chain.onChange({ type: 'pre-change', session: 'sa', tool: 'write', paths: ['a.js'] })
  await chain.onChange({ type: 'pre-change', session: 'sb', tool: 'write', paths: ['b.js'] })
  const a = chain.status('sa')
  const b = chain.status('sb')
  assert.equal(a.position.stageId, b.position.stageId, '两条新会话进度应相同')
})

console.log('\n# V5 链状态必须能说明「停在哪」')

check('停在第一步时能说清位置', async () => {
  const chain = freshChain()
  const st = chain.status('v5')
  assert.ok(st.position.stageId.length > 0, '要能说出停在哪一步')
  assert.equal(st.complete, false, '没走完不能说闭环')
  assert.ok(st.summary.length > 0, '要有一句人能读的状态')
})

console.log('\n# V6 改码前事件在链未走完时必须拒绝')

check('链没走完时 pre-change 不被放行', async () => {
  const chain = freshChain()
  const S = 'v6'
  await chain.onChange({ type: 'pre-change', session: S, tool: 'write', paths: ['a.js'] })
  const second = await chain.onChange({ type: 'pre-change', session: S, tool: 'write', paths: ['b.js'] })
  // 只走了第 1 步，后面 6 步没证据 → 不得放行继续改码
  assert.equal(second.allowed, false, '链没走完却放行了改码')
  assert.ok(String(second.reason ?? '').length > 0, '拒绝要给出理由')
})

if (failures.length > 0) {
  console.log(`\n合计：通过 ${pass} 项，失败 ${failures.length} 项`)
  for (const line of failures) console.log(`  FAIL ${line}`)
} else {
  console.log(`\n合计：通过 ${pass} 项，失败 0 项`)
  console.log(`\n${pass} checks passed`)
}
