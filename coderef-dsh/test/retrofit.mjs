/**
 * 存量项目专项改造链的机制测试，零依赖，参照 test/skill-probe-asset.mjs 的极简 check 风格。
 *
 * 关注点不是"调了什么"，而是"什么被拒绝"：跳级要拒绝，静默空要拒绝，
 * AI 不能替人确认，反推需求不能变成事实，链上不提供任何改码出口。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createStageMachine } from '../src/skill/stages.js'
import { createRetrofitChain, RETROFIT_STAGES } from '../src/skill/retrofit.js'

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

function makeChain(session = 'r1') {
  const stages = createStageMachine({ stages: RETROFIT_STAGES })
  const chain = createRetrofitChain({ stages, log: silent })
  return { stages, chain, session }
}

/** 去注释后的源码，用于检查"不得引入"而不被注释里的词误伤。 */
const strippedSource = readFileSync(new URL('../src/skill/retrofit.js', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '')

/** 走到第 n 步（n=1..4），确认阶段带人确认；from 表示已经记了几步。 */
function walk(chain, upto = 4, from = 0) {
  const steps = [
    ['reverse-requirement', { summary: '原始意图：用户登录一次即可访问全站' }],
    ['what-built', { summary: '实际做成：三套独立登录页与两份 session 实现' }],
    ['derive', { summary: '推导：需求被拆成多个子系统，验证是否本该如此', confirmedBy: '产品经理-李' }],
    ['conclude', { summary: '结论：状态与原始需求偏离，重复实现属历史演进', confirmedBy: '架构师-王' }],
  ]
  for (let i = from; i < upto; i += 1) {
    const result = chain.record(steps[i][0], steps[i][1])
    assert.equal(result.ok, true, `第 ${i + 1} 步应通过：${result.reason}`)
  }
  return steps
}

console.log('\n# retrofit · 存量项目专项改造链')

await check('1. 四阶段常量存在、顺序正确、不可改', () => {
  assert.ok(Array.isArray(RETROFIT_STAGES))
  assert.equal(RETROFIT_STAGES.length, 4)
  assert.deepEqual(RETROFIT_STAGES.map(stage => stage.id), [
    'reverse-requirement', 'what-built', 'derive', 'conclude',
  ])
  assert.deepEqual(RETROFIT_STAGES.map(stage => stage.title), [
    '反推原始需求', '对照做成了什么', '持续推导', '形成结论',
  ])
  assert.deepEqual(RETROFIT_STAGES.map(stage => stage.requiresConfirmation), [false, false, true, true])
  assert.equal(Object.isFrozen(RETROFIT_STAGES), true)
  assert.equal(Object.isFrozen(RETROFIT_STAGES[0]), true)
  assert.throws(() => { RETROFIT_STAGES[0].id = 'x' }, TypeError)
})

await check('2. 跳级被拒，理由含"不可跳级"且停在哪步', () => {
  const { chain, stages } = makeChain()
  const refused = chain.record('derive', { summary: '直接推导' })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /不可跳级/)
  assert.match(refused.reason, /反推原始需求/)
  assert.match(refused.reason, /第 1\/4 步/)
  assert.match(refused.reason, /已留证 0\/4 步/)
  assert.equal(stages.current(), 'reverse-requirement', '拒绝不应推进阶段机')
})

await check('3. 静默空（null / 0 / [] / 空串 / 空对象）被拒，理由含"静默空不算通过"', () => {
  const { chain, stages } = makeChain()
  for (const empty of [null, undefined, 0, '', [], {}]) {
    const refused = chain.record('reverse-requirement', empty)
    assert.equal(refused.ok, false, `${JSON.stringify(empty)} 应被拒`)
    assert.match(refused.reason, /静默空不算通过/)
  }
  assert.equal(stages.current(), 'reverse-requirement')
  const ok = chain.record('reverse-requirement', { summary: '非空证据' })
  assert.equal(ok.ok, true)
})

await check('4. 需确认阶段无 confirmedBy → 拒，理由具体到缺什么', () => {
  const { chain } = makeChain()
  chain.record('reverse-requirement', { summary: '原始需求' })
  chain.record('what-built', { summary: '做成什么' })
  const refused = chain.record('derive', { summary: '有内容但没人确认' })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /持续推导/)
  assert.match(refused.reason, /confirmedBy/)
  assert.match(refused.reason, /AI 不得自行确认/)
  const still = chain.status()
  assert.equal(still.stage, 'derive')
  assert.equal(still.items.length, 2)
})

await check('5. 带 confirmedBy → 通过，人侧来源原样留在证据里', () => {
  const { chain } = makeChain()
  chain.record('reverse-requirement', { summary: '原始需求' })
  chain.record('what-built', { summary: '做成什么' })
  const ok = chain.record('derive', { summary: '推导内容', confirmedBy: '产品经理-李' })
  assert.equal(ok.ok, true)
  assert.match(ok.reason, /由 产品经理-李 确认/)
  const derive = chain.status().items.find(item => item.stage === 'derive')
  assert.equal(derive.confirmedBy, '产品经理-李')
  assert.equal(derive.evidence.confirmedBy, '产品经理-李')
})

await check('6. 空 confirmedBy（空串 / 空白）同样算无人确认', () => {
  const { chain } = makeChain()
  chain.record('reverse-requirement', { summary: '原始需求' })
  chain.record('what-built', { summary: '做成什么' })
  for (const by of ['', '   ', 42]) {
    const refused = chain.record('derive', { summary: '推导内容', confirmedBy: by })
    assert.equal(refused.ok, false, `${JSON.stringify(by)} 不应算人确认`)
    assert.match(refused.reason, /confirmedBy/)
  }
})

await check('7. 反推需求自动补 claimType:"hypothesis"，结论阶段不得抹掉', () => {
  const { chain } = makeChain()
  chain.record('reverse-requirement', { summary: '用户原始需求' })
  const first = chain.status().items.find(item => item.stage === 'reverse-requirement')
  assert.equal(first.evidence.claimType, 'hypothesis')
  // 调用方即便塞了 fact，也不许把反推需求升级成已验证事实
  const { chain: chain2 } = makeChain()
  chain2.record('reverse-requirement', { summary: '用户原始需求', claimType: 'fact' })
  assert.equal(chain2.status().items[0].evidence.claimType, 'hypothesis')
  walk(chain2, 4, 1)
  const again = chain2.status().items.find(item => item.stage === 'reverse-requirement')
  assert.equal(again.evidence.claimType, 'hypothesis', '走到结论也不能把假设变成事实')
})

await check('8. 走完四步 → complete=true，stepsCompleted/stepsTotal 正确', () => {
  const { chain } = makeChain()
  assert.equal(chain.status().complete, false)
  walk(chain, 4)
  const status = chain.status()
  assert.equal(status.complete, true)
  assert.equal(status.stepsCompleted, 4)
  assert.equal(status.stepsTotal, 4)
  assert.equal(status.stage, 'conclude')
  assert.deepEqual(status.items.map(item => item.stage), [
    'reverse-requirement', 'what-built', 'derive', 'conclude',
  ])
})

await check('9. status 不臆造未记录项', () => {
  const { chain } = makeChain()
  const empty = chain.status()
  assert.deepEqual(empty.items, [])
  assert.equal(empty.stepsCompleted, 0)
  assert.equal(empty.stage, 'reverse-requirement')
  chain.record('reverse-requirement', { summary: '只走了一步' })
  const one = chain.status()
  assert.equal(one.items.length, 1)
  assert.equal(one.stepsCompleted, 1)
  assert.equal(one.stage, 'what-built')
  assert.equal(one.items.some(item => item.stage === 'conclude'), false)
  assert.equal(one.complete, false)
})

await check('10. 不提供 write/apply/commit 之类 API', () => {
  const exportedFunctions = Object.entries({ createRetrofitChain, RETROFIT_STAGES })
    .filter(([, value]) => typeof value === 'function')
    .map(([name]) => name)
  assert.deepEqual(exportedFunctions, ['createRetrofitChain'])
  const { chain } = makeChain()
  const chainFunctions = Object.entries(chain).filter(([, value]) => typeof value === 'function').map(([name]) => name)
  // signingDraft 是给「签字工具」取待签载荷用的：它只读不写，
  // 名字里也没有 write/save/apply 这类动词，仍符合「链本身不落盘」的约束。
  assert.deepEqual(chainFunctions, ['record', 'status', 'signingDraft'])
  for (const name of [...exportedFunctions, ...chainFunctions]) {
    assert.doesNotMatch(name, /write|apply|commit|save|persist|execute|guard|change/i, `发现写/改码通道：${name}`)
  }
  assert.equal(/from\s+['"]node:fs['"]/.test(strippedSource), false, '不得写文件')
  assert.equal(/change_guard|changeGuard/.test(strippedSource), false, '不给 guard 拒绝权')
  assert.equal(/backend\.call|\bkernel\b|coderef_/.test(strippedSource), false, '不得调内核')
})

await check('11. 复用传入的 stages（不建第二套状态机）', () => {
  const { chain, stages } = makeChain()
  assert.equal(typeof stages.enter, 'function')
  chain.record('reverse-requirement', { summary: '原始需求' })
  assert.equal(stages.current(), 'what-built', '第一步应推进传入的阶段机')
  chain.record('what-built', { summary: '做成什么' })
  assert.equal(stages.current(), 'derive', '第二步应继续推进同一个阶段机')
  assert.equal(chain.status().stage, stages.current(), '链条位置与阶段机当前位置一致（未接确认门前）')
  assert.equal(/import[^;]*createStageMachine/.test(strippedSource), false, '模块内不得 import 阶段机工厂')
  assert.equal(/=\s*createStageMachine\s*\(/.test(strippedSource), false, '模块内不得自建第二套阶段机')
})

await check('12. 未知阶段被拒，理由列出合法阶段', () => {
  const { chain } = makeChain()
  const refused = chain.record('probe-scan', { summary: '不属于本链' })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /未知阶段/)
  assert.match(refused.reason, /1\.reverse-requirement → 2\.what-built → 3\.derive → 4\.conclude/)
  assert.equal(chain.status().items.length, 0)
})

console.log(`\n${passed} / 12 项通过`)
