/**
 * 专项改造链「真跑一轮」——对象就是本仓库（mods/coderef-dsh）。
 *
 * 和 test/retrofit.mjs 的分工：
 *   retrofit.mjs      问「门会不会拒绝」（跳级 / 静默空 / AI 自确认）；
 *   retrofit-run.mjs  问「走完一轮到底产出了什么」（本次补的内容契约 + 落盘）。
 *
 * 硬纪律（照抄任务约束，违反就不算跑通）：
 *   1. 不编内容——第①步的每条需求、第②步的每个「做成了 / 没做」、第③步的每条
 *      finding 都从磁盘现读现算（文件、行号、计数、intent 里的原话），不手抄结论。
 *   2. 没走完就不算跑通——第③步需要人确认，AI 不得自确认，所以真实运行停在 2/4，
 *      第③步内容以 pending 落盘等人签。本文件明确断言 complete === false，
 *      不把「2/4」粉饰成「跑通」。
 *   3. 第③④步的「人能过」路径必须另有验证——用内存链 + 明标夹具的确认人跑一遍，
 *      证明门开了之后第④步能收口，而不是只证明门会拒。
 *
 * 自治性：唯一未入库的 DREAM.md 走 test/helpers/retrofit-fixture.mjs 的最小夹具；
 * journal 落在测试自建的临时目录，不再读工作区里的 `.coderef/retrofit/journal.json`。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStageMachine } from '../src/skill/stages.js'
import { createRetrofitChain, RETROFIT_STAGES, renderRetrofit } from '../src/skill/retrofit.js'
import {
  buildEvidence,
  loadJournalOrFixture,
  readTextOrFixture,
  survey,
} from './helpers/retrofit-fixture.mjs'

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
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

console.log('\n# retrofit-run · 专项改造链真跑一轮（对象：本仓库）')

const facts = survey(ROOT)
const evidence = buildEvidence(facts)

/** 测试自建落盘点：不读也不写工作区里的未入库产物。 */
const tmpRoot = mkdtempSync(join(tmpdir(), 'coderef-retrofit-run-'))
const journalPath = join(tmpRoot, 'journal.json')
const projectJournal = {
  // 没有 journal 就是「从头开始」，不是异常；但文件在却解析不了要炸出来，
  // 不能被当成「没有记录」静默降级成 0/4。
  load: () => {
    const loaded = loadJournalOrFixture(journalPath, () => null)
    return loaded.source === 'disk' ? loaded.state : null
  },
  save: (_session, state) => {
    mkdirSync(dirname(journalPath), { recursive: true })
    writeFileSync(journalPath, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
  },
}
const SESSION = 'project'

const makeChain = (options = {}) => createRetrofitChain({
  stages: createStageMachine({ stages: RETROFIT_STAGES }),
  log: silent,
  contentContract: true,
  ...options,
})

await check('0. 新鲜 clone 自洽：缺梦境文件 / journal 时返回夹具，不再 ENOENT', () => {
  const missingDream = join(ROOT, '.coderef', 'dream', '__selftest_missing__.md')
  const dreamRead = readTextOrFixture(missingDream, '# 夹具\nfindings=0')
  assert.equal(dreamRead.source, 'fixture')
  assert.match(dreamRead.text, /findings=0/)
  const missingJournal = join(tmpRoot, '__selftest_missing__.json')
  let loaded
  assert.doesNotThrow(() => {
    loaded = loadJournalOrFixture(missingJournal, () => ({ items: [], pending: [] }))
  })
  assert.equal(loaded.source, 'fixture')
  assert.deepEqual(loaded.state, { items: [], pending: [] })
  assert.ok(facts.dreamSource === 'disk' || facts.dreamSource === 'fixture', '梦境证据来源必须可追溯')
})

await check('1. 第①步：反推原始需求落进链里，且被强制标为 hypothesis', () => {
  // 每次运行先归零 Journal：本轮要产出一份新的真实记录，不能让上一轮的位置顶掉
  mkdirSync(dirname(journalPath), { recursive: true })
  writeFileSync(journalPath, JSON.stringify({ items: [], pending: [] }), 'utf8')

  const chain = makeChain({ journal: projectJournal })
  const result = chain.record('reverse-requirement', evidence.reverseRequirement, SESSION)
  assert.equal(result.ok, true, `第①步应被记录：${result.reason}`)
  assert.match(result.reason, /第 1\/4 步/)
  assert.match(result.reason, /hypothesis/)
  const item = chain.status(SESSION).items.find(entry => entry.stage === 'reverse-requirement')
  assert.equal(item.evidence.claimType, 'hypothesis', '反推需求不得被当成事实')
  assert.equal(item.evidence.sources.length, 6)
  assert.ok(item.evidence.sources.includes('intent:intent/L0-0001.json#provenance.quote'))
  // 人类原话确实是磁盘上读到的，不是编的
  assert.equal(item.evidence.quotes[0], facts.l0.provenance.quote)
  assert.match(item.evidence.quotes[0], /mcp/i)
})

await check('2. 第②步：做成了什么 + 没做什么，都以磁盘计数为证', () => {
  const chain = makeChain({ journal: projectJournal })
  const result = chain.record('what-built', evidence.whatBuilt, SESSION)
  assert.equal(result.ok, true, `第②步应被记录：${result.reason}`)
  const status = chain.status(SESSION)
  assert.equal(status.stepsCompleted, 2)
  assert.equal(status.stage, 'derive', '第②步之后应停在「持续推导」')
  const built = status.items.find(entry => entry.stage === 'what-built').evidence
  assert.ok(built.built.length >= 5)
  assert.ok(built.notBuilt.length >= 3, '「没做什么」必须显式给出')
  assert.match(built.built[0].what, new RegExp(`${facts.srcFileCount} 个模块`), '数字应来自现场统计')
  // 「有记录入口」才算过。没入口时那条 finding 必须出现并点名 0 处；
  // 有入口（比如清单里的签字工具）时就不该再报这一条——修好的问题不能当成未修。
  assert.ok(
    (facts.recordCallSites > 0) || built.notBuilt.some(item => /0 处/.test(item.what)),
    '要么点名「0 处记录入口」，要么入口真的存在（不能两样都没有）',
  )
})

await check('3. 第③步：AI 无 confirmedBy → 被拒，内容存为 pending，不计入已走步数', () => {
  const chain = makeChain({ journal: projectJournal })
  const result = chain.record('derive', evidence.derive, SESSION)
  assert.equal(result.ok, false, '第③步不能由 AI 自己放行')
  assert.match(result.reason, /需要人确认/)
  assert.match(result.reason, /confirmedBy/)
  assert.match(result.reason, /AI 不得自行确认/)
  assert.match(result.reason, /待确认/)
  const status = chain.status(SESSION)
  assert.equal(status.stepsCompleted, 2, '未确认的那一步不得计入已走步数')
  assert.equal(status.complete, false, '没走完就是没走完')
  assert.equal(status.stage, 'derive')
  assert.equal(status.pending.length, 1)
  assert.equal(status.pending[0].stage, 'derive')
  assert.equal(status.pending[0].evidence.findings.length, evidence.derive.findings.length, '内容不丢：pending 里是货真价实的 6 条 finding')
})

await check('4. 第④步：跳过未确认的第③步 → 不可跳级（顺序仍是契约）', () => {
  const chain = makeChain({ journal: projectJournal })
  const result = chain.record('conclude', { ...evidence.conclude, confirmedBy: '任何人' }, SESSION)
  assert.equal(result.ok, false)
  assert.match(result.reason, /不可跳级/)
  assert.match(result.reason, /持续推导/)
})

await check('5. 落盘：新链（模拟进程重启）从临时 journal 恢复 2/4 与待确认内容', () => {
  assert.equal(existsSync(journalPath), true, 'journal 应已落盘')
  const onDisk = JSON.parse(readFileSync(journalPath, 'utf8'))
  assert.equal(onDisk.items.length, 2)
  assert.equal(onDisk.pending.length, 1)
  const fresh = makeChain({ journal: projectJournal })
  const status = fresh.status(SESSION)
  assert.equal(status.stepsCompleted, 2, '重启后不应退回 0/4')
  assert.equal(status.stage, 'derive')
  assert.equal(status.pending.length, 1)
  assert.equal(status.items[0].stage, 'reverse-requirement')
  assert.equal(status.items[1].stage, 'what-built')
})

await check('6. 注入文案：不再报步数，说清查到哪、在等你点头', () => {
  const status = makeChain({ journal: projectJournal }).status(SESSION)
  const line = renderRetrofit(status)
  // 用户听不懂「未闭环 2/4 步」，改说这件事本身：「初衷 vs 实际」
  assert.match(line, /初衷 vs 实际/)
  assert.doesNotMatch(line, /未闭环|\d\/4/)
  // 阶段名也换成人话：derive → 该不该这样
  assert.match(line, /该不该这样/)
  assert.match(line, /等你点头/)
  // 0/4 时与 index.js 现文案逐字一致，接上不会让 UI 既有断言漂移
  assert.match(renderRetrofit({ stepsCompleted: 0, stepsTotal: 4, stage: 'reverse-requirement', complete: false, items: [], pending: [] }), /还没查过.*要我查吗/)
})

await check('7. 内容契约：只给 summary 的「证据」被拒（这是原来的假门）', () => {
  const chain = makeChain()
  const result = chain.record('reverse-requirement', { summary: '这个项目最初想做治理' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /只给 summary 不算/)
  assert.match(result.reason, /requirement \/ sources/)
})

await check('8. 内容契约：引用不可核验 / 需求是占位符 → 拒', () => {
  const chain = makeChain()
  const noRef = chain.record('reverse-requirement', { requirement: '把治理搬到宿主接缝上，不留 MCP 出口', sources: ['README 里好像写过'] })
  assert.equal(noRef.ok, false)
  assert.match(noRef.reason, /不是可核验形式/)
  const placeholder = chain.record('reverse-requirement', { requirement: 'TODO', sources: ['file:README.md'] })
  assert.equal(placeholder.ok, false)
  assert.match(placeholder.reason, /非占位/)
})

await check('9. 内容契约：推导全是 should → 视为背书而拒', () => {
  const chain = makeChain()
  chain.record('reverse-requirement', evidence.reverseRequirement)
  chain.record('what-built', evidence.whatBuilt)
  const allGood = {
    findings: [{ aspect: '现状', verdict: 'should', why: '代码现状完全符合初衷', evidence: 'file:README.md' }],
    confirmedBy: '夹具',
  }
  const result = chain.record('derive', allGood)
  assert.equal(result.ok, false)
  assert.match(result.reason, /背书/)
})

await check('10. 内容契约：结论句超长 / 无句号 / decision 非法 → 拒', () => {
  const chain = makeChain()
  chain.record('reverse-requirement', evidence.reverseRequirement)
  chain.record('what-built', evidence.whatBuilt)
  chain.record('derive', { ...evidence.derive, confirmedBy: '夹具' })
  const tooLong = chain.record('conclude', { decision: 'keep', sentence: `${'很长'.repeat(90)}。`, confirmedBy: '夹具' })
  assert.equal(tooLong.ok, false)
  assert.match(tooLong.reason, /超过 160 字/)
  const noStop = chain.record('conclude', { decision: 'keep', sentence: '一句话但是没句号', confirmedBy: '夹具' })
  assert.equal(noStop.ok, false)
  assert.match(noStop.reason, /句号/)
  const badDecision = chain.record('conclude', { decision: 'maybe', sentence: '一句话。', confirmedBy: '夹具' })
  assert.equal(badDecision.ok, false)
  assert.match(badDecision.reason, /decision/)
})

await check('11. 确认后第③④步能收口：夹具链走完 4/4，结论句进注入（证明门开了能过）', () => {
  // 夹具：内存链 + 明标「夹具」的确认人。只证明「有人签了就能过」这条通道，
  // 不冒充真实项目已被人确认——真实 journal 仍停在 2/4。
  const chain = makeChain()
  const step1 = chain.record('reverse-requirement', evidence.reverseRequirement)
  const step2 = chain.record('what-built', evidence.whatBuilt)
  const step3 = chain.record('derive', { ...evidence.derive, confirmedBy: '夹具（验证确认通道）' })
  const step4 = chain.record('conclude', { ...evidence.conclude, confirmedBy: '夹具（验证确认通道）' })
  for (const [i, step] of [step1, step2, step3, step4].entries()) {
    assert.equal(step.ok, true, `夹具第 ${i + 1} 步应通过：${step.reason}`)
  }
  const status = chain.status()
  assert.equal(status.complete, true)
  assert.equal(status.stepsCompleted, 4)
  assert.equal(status.pending.length, 0, '真正记入后待确认副本应被清掉')
  const line = renderRetrofit(status)
  assert.match(line, /查清了/)
  assert.ok(line.includes(evidence.conclude.sentence), '结论句应原样进注入，不转述')
})

await check('12. 真实运行如实报告：卡在第 3 步，不假装四步都完成', () => {
  const status = makeChain({ journal: projectJournal }).status(SESSION)
  assert.equal(status.complete, false, '真实 journal 必须仍是未闭环')
  assert.equal(status.stepsCompleted, 2)
  assert.equal(status.stage, 'derive')
  assert.equal(status.pending.length, 1, '第③步内容待人来签')
  // 结论句已产出，但没有以假确认混进 items
  assert.equal(status.items.some(item => item.stage === 'conclude'), false)
  const pendingConclude = status.pending.find(item => item.stage === 'conclude')
  assert.equal(pendingConclude, undefined, '第④步还没提出，不能预置')
})

console.log(`\n  ${passed} checks passed`)

rmSync(tmpRoot, { recursive: true, force: true })
