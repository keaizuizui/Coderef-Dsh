/**
 * 专项改造链的「看得见、能签字」入口测试。
 *
 * 卡住的地方不是机制坏了，而是用户只能看到「有发现想跟你确认」——不知道是哪几条，就无从点头。
 * 本文件钉住三件事：
 *   A. 注入里给分类计数（人话），并留一个「要看清单吗」的口子；
 *   B. 清单把 6 条原样摊开（每条说的是什么、为什么、去哪看），不转述、不补写；
 *   C. 清单里那份内容确实能被签——签了推进、不签仍挂着、空 confirmedBy 一律被拒。
 *
 * 断言对象优先读工作区 journal；新鲜 clone 没有这个未入库产物时，用
 * test/helpers/retrofit-fixture.mjs 从入库文件现算出的最小状态注入（2/4 + 6 条待确认），
 * 断言本身一条不降。只有「能签」那条用带明标确认人的内存副本，因为它不该改动真实记录。
 */

import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStageMachine } from '../src/skill/stages.js'
import {
  createRetrofitChain,
  RETROFIT_STAGES,
  renderRetrofit,
  renderRetrofitPending,
  signingDraft,
} from '../src/skill/retrofit.js'
import { buildFixtureState, loadJournalOrFixture } from './helpers/retrofit-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    console.error(`FAIL  ${label}\n${error?.stack ?? error}`)
    process.exitCode = 1
  }
}

const silent = { debug() {}, info() {}, warn() {} }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const JOURNAL = join(ROOT, '.coderef', 'retrofit', 'journal.json')

/** 用户不该看到的内部字段名：出现即等于没说人话。 */
const INTERNAL_WORDS = /should-not|\bpartial\b|\bderive\b|\bconclude\b|reverse-requirement|what-built|\bverdict\b|\bfindings\b/

/**
 * 用 journal 内容造一条链（只读，不回写）。
 * contentContract 与 index.js 的接线保持一致，这样「能签」的结论对真实接线同样成立。
 * @param {any} state
 */
function chainOn(state) {
  return createRetrofitChain({
    stages: createStageMachine({ stages: RETROFIT_STAGES }),
    log: silent,
    contentContract: true,
    journal: { load: () => state, save: () => {} },
  })
}

console.log('\n# retrofit-visible · 发现能被看见、能被签字')

// 磁盘上有就读磁盘；没有就用入库文件现算的夹具，绝不 ENOENT。
// 文件存在但 JSON 坏掉仍照常抛——不能被当成「没跑过」静默降级。
const loaded = loadJournalOrFixture(JOURNAL, () => buildFixtureState(ROOT).state)
const journal = loaded.state
console.log(`  journal 来源：${loaded.source}`)
const state = chainOn(journal).status('project')
const pendingItem = state.pending[0]
const findings = Array.isArray(pendingItem?.evidence?.findings) ? pendingItem.evidence.findings : []

check('0. 新鲜 clone 自洽：缺 journal 路径时返回夹具状态，不再 ENOENT', () => {
  const missing = join(ROOT, '.coderef', 'retrofit', '__selftest_missing__.json')
  let missingLoaded
  assert.doesNotThrow(() => {
    missingLoaded = loadJournalOrFixture(missing, () => buildFixtureState(ROOT).state)
  })
  assert.equal(missingLoaded.source, 'fixture')
  assert.equal(missingLoaded.state.pending.length, 1)
  assert.equal(missingLoaded.state.pending[0].evidence.findings.length, 6)
  assert.equal(missingLoaded.state.items.length, 2)
})

check('1. 待确认内容里是 6 条真实发现，3 条不该这样 / 2 条做了一半 / 1 条这样是对的', () => {
  assert.equal(state.pending.length, 1, 'journal 里应只有一份待确认内容')
  assert.equal(findings.length, 6)
  const count = verdict => findings.filter(item => item.verdict === verdict).length
  assert.equal(count('should-not'), 3)
  assert.equal(count('partial'), 2)
  assert.equal(count('should'), 1)
})

check('2. 注入行给出分类计数，并从「有发现」变成「几条、各是什么倾向」', () => {
  const line = renderRetrofit(state)
  assert.match(line, /初衷 vs 实际/)
  assert.match(line, /该不该这样/)
  assert.match(line, /3 件事这项目不该这样/)
  assert.match(line, /2 件做了一半/)
  assert.match(line, /1 件这样是对的/)
  // 计数先于入口：先让人知道有什么，再问要不要看
  assert.ok(line.indexOf('3 件事') < line.indexOf('要看清单吗'), '分类计数应在「要看清单吗」之前')
  assert.match(line, /等你点头/)
})

check('3. 注入行里不出现内部字段名，也不报 2/4 步', () => {
  const line = renderRetrofit(state)
  assert.doesNotMatch(line, INTERNAL_WORDS, `注入里出现了内部词：${line}`)
  assert.doesNotMatch(line, /未闭环|\d\/4/)
})

check('4. 注入行在 4000 字节预算内（留出别的注入段位置）', () => {
  const bytes = Buffer.byteLength(renderRetrofit(state), 'utf8')
  assert.ok(bytes > 0)
  assert.ok(bytes < 4000, `注入行 ${bytes} 字节，超预算`)
})

check('5. 清单：6 条一条不落地原样出现（说的是什么 + 为什么 + 去哪看）', () => {
  const list = renderRetrofitPending(state)
  for (const item of findings) {
    assert.ok(list.includes(item.aspect), `清单缺少这一条：${item.aspect}`)
    assert.ok(list.includes(item.why), `清单缺少理由：${item.aspect}`)
  }
  assert.equal((list.match(/看哪里：/g) ?? []).length, 6, '每条都要能点开看证据')
  assert.ok(list.includes('6 条发现'))
})

check('6. 清单：分组标题说人话，不出现内部字段名', () => {
  const list = renderRetrofitPending(state)
  assert.match(list, /### 这项目不该这样（3 条）/)
  assert.match(list, /### 做了一半（2 条）/)
  assert.match(list, /### 这样是对的（1 条）/)
  assert.doesNotMatch(list.split('\n').filter(line => /^#{2,3} /.test(line)).join('\n'), INTERNAL_WORDS)
})

check('7. 清单带上下文：当初想干什么、实际做成了什么，否则人无法判断该不该这样', () => {
  const list = renderRetrofitPending(state)
  const requirement = state.items.find(item => item.stage === 'reverse-requirement')?.evidence?.requirement
  assert.ok(typeof requirement === 'string' && requirement.length > 0)
  assert.ok(list.includes(requirement), '清单要原样带上反推出来的初衷，供人核对')
  assert.match(list, /实际做成了什么：做成了 \d+ 项，没做 \d+ 项/)
})

check('8. 清单写明签字之后会发生什么，以及不签会怎样', () => {
  const list = renderRetrofitPending(state)
  assert.match(list, /## 签字之后会怎样/)
  assert.match(list, /接着进到「结论」这一步/)
  assert.match(list, /也要你再签一次/)
  assert.match(list, /不签：/)
  assert.match(list, /不计入已走过的步数/)
  assert.match(list, /## 怎么签/)
  assert.match(list, /AI 不能替你写/)
})

check('9. 清单里的条数来自真实数据，不是写死的 6', () => {
  const one = {
    ...state,
    pending: [{ ...pendingItem, evidence: { findings: [findings[0]] } }],
  }
  const list = renderRetrofitPending(one)
  assert.match(list, /1 条发现/)
  assert.match(list, /这 1 条记为这一步走完/)
  assert.doesNotMatch(list, /6 条发现/)
})

check('10. 计数不说 0：某类一条都没有就整类不提', () => {
  const onlyShould = {
    ...state,
    pending: [{ ...pendingItem, evidence: { findings: findings.filter(item => item.verdict === 'should') } }],
  }
  const line = renderRetrofit(onlyShould)
  assert.match(line, /1 件这样是对的/)
  assert.doesNotMatch(line, /0 件|0 件事/)
})

check('11. 没有待确认内容时，清单如实说没有，注入退回「还在查」', () => {
  const idle = { ...state, pending: [], stepsCompleted: 1, stage: 'what-built' }
  assert.match(renderRetrofitPending(idle), /现在没有等你确认的事/)
  assert.match(renderRetrofit(idle), /还在查.*实际做成了什么/)
  assert.equal(signingDraft(idle), null)
})

check('12. 按清单签了字：这一步真的记进去，步数 +1，待确认副本清掉', () => {
  const chain = chainOn(journal)
  const draft = signingDraft(journal)
  assert.equal(draft.stage, pendingItem.stage)
  const signed = chain.record(draft.stage, { ...draft.evidence, confirmedBy: '夹具（验证签字通道）' }, 'project')
  assert.equal(signed.ok, true, `签字应被接受：${signed.reason}`)
  const after = chain.status('project')
  assert.equal(after.stepsCompleted, 3, '签完这一步应从 2/4 走到 3/4')
  assert.equal(after.pending.length, 0, '签过之后待确认副本不该留着')
  assert.equal(after.stage, 'conclude', '签完应进到下一步「结论」')
  assert.match(renderRetrofit(after), /还在查.*结论/)
})

check('13. 草稿里的确认人留空：原样塞回去会被拒，无法把 AI 自签伪装成人签', () => {
  const chain = chainOn(journal)
  const draft = signingDraft(journal)
  assert.equal(draft.evidence.confirmedBy, '', '草稿的确认人必须是空的')
  const refused = chain.record(draft.stage, draft.evidence, 'project')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /需要人确认/)
  assert.match(refused.reason, /AI 不得自行确认/)
  assert.equal(chain.status('project').stepsCompleted, 2, '拒了就不能推进步数')
})

check('14. 结论那一份待确认内容，注入带出草稿句子供人判断', () => {
  const withSentence = {
    ...state,
    stage: 'conclude',
    items: [...state.items, { stage: 'derive', evidence: { findings }, confirmedBy: '夹具', at: 'x' }],
    pending: [{
      stage: 'conclude',
      evidence: { decision: 'partly-rework', sentence: '治理搬到了宿主接缝，但三条链只做了门没做内容，该返工。' },
      reason: '缺少 confirmedBy',
      at: 'x',
    }],
  }
  const line = renderRetrofit(withSentence)
  assert.match(line, /草稿是「治理搬到了宿主接缝/)
  assert.match(line, /结论/)
  assert.match(line, /要看清单吗/)
  assert.doesNotMatch(line, INTERNAL_WORDS)
})

console.log(`\n  ${passed} checks passed`)
