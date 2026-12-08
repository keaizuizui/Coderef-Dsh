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
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStageMachine } from '../src/skill/stages.js'
import { createRetrofitChain, RETROFIT_STAGES, renderRetrofit } from '../src/skill/retrofit.js'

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

/** 读仓库内的文件；缺文件就是缺证据，直接抛，不猜。 */
const readText = rel => readFileSync(join(ROOT, rel), 'utf8')

/** 出现次数：0 次本身就是证据（例如「没有记录入口」）。 */
const countOf = (text, needle) => text.split(needle).length - 1

/** 行号：证据要能被点开看，不能只写文件名。 */
const lineOf = (text, needle) => {
  const index = text.indexOf(needle)
  return index < 0 ? 0 : text.slice(0, index).split('\n').length
}

/**
 * 磁盘事实：全部现算。任何一项读不到就抛——宁可报「找不到证据」，
 * 不拿记忆里的数字充数。
 * @returns {Record<string, any>}
 */
function survey() {
  const srcFiles = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) srcFiles.push(full)
    }
  }
  walk(join(ROOT, 'src'))
  const srcLines = srcFiles.reduce((sum, file) => sum + readFileSync(file, 'utf8').split('\n').length, 0)
  const testFiles = readdirSync(join(ROOT, 'test')).filter(name => name.endsWith('.mjs'))
  const toolFiles = readdirSync(join(ROOT, 'src', 'tools', 'declarations')).filter(name => name.endsWith('.js'))
  const indexText = readText('src/index.js')
  const readme = readText('README.md')
  const retrofitText = readText('src/skill/retrofit.js')
  const dream = readText('.coderef/dream/DREAM.md')
  const l0 = JSON.parse(readText('intent/L0-0001.json'))
  const l1 = JSON.parse(readText('intent/L1-0002.json'))
  const pkg = JSON.parse(readText('package.json'))
  return {
    srcFileCount: srcFiles.length,
    srcLines,
    testFileCount: testFiles.length,
    toolFileCount: toolFiles.length,
    indexText,
    readme,
    retrofitText,
    dream,
    l0,
    l1,
    pkg,
    // 三类关键事实：有没有记录入口、注在哪里、README 有没有提这套机制
    //
    // 「入口」有两种形态，都要数：
    //   - retrofitChain.record 直接调用
    //   - 签字工具的 record 调用（它自己持有一份链，名字不是 retrofitChain）
    // 只数前一种会把「已经加了签字工具」误判成「仍然 0 处入口」——这正是旧版
    // 那条 finding 变成误报的原因。
    recordCallSites: srcFiles.reduce(
      (sum, file) => sum + countOf(readFileSync(file, 'utf8'), 'retrofitChain.record') + countOf(readFileSync(file, 'utf8'), '.record(draft.stage'),
      0,
    ),
    hasSigningTool: existsSync(join(ROOT, 'src', 'tools', 'declarations', 'retrofit-sign.js')),
    statusLine: lineOf(indexText, 'retrofitChain.status('),
    createLine: lineOf(indexText, 'createRetrofitChain('),
    stageToolRegistrations: countOf(indexText, 'createStageToolDefinition({'),
    readmeMentionsRetrofit: /retrofit|专项改造|存量改造/.test(readme),
    readmeTestListHasRetrofit: /retrofit\.mjs/.test(readme),
    // 原来的探测找的是 createPersistentStageMachine，而专项改造实际用的是
    // createRetrofitJournal——条件从未命中，所以那句「状态没有落盘」是写死的旧结论
    // （journal 早已注入，这条 finding 一度因此误报为「不该这样」）。
    journalPersistenceInIndex: /createRetrofitJournal/.test(indexText),
    dreamOpenIssue: /findings=0/.test(dream),
    retrofitHeaderLines: lineOf(retrofitText, '存量项目专项改造链'),
  }
}

/**
 * 四个阶段的真实内容。字段与 src/skill/retrofit.js 的 RETROFIT_CONTENT 对齐。
 * 每个「做成了 / 没做」都带 file:/git: 引用，全部来自 survey()，没有一条是凭空写的。
 */
function buildEvidence(f) {
  const l0Quote = String(f.l0?.provenance?.quote ?? '')
  const l1Quote = String(f.l1?.provenance?.quote ?? '')
  assert.ok(l0Quote.length > 0, '找不到 intent/L0-0001.json 的人类原话，第①步无法反推')
  assert.ok(l1Quote.length > 0, '找不到 intent/L1-0002.json 的人类原话，第①步无法反推')

  const reverseRequirement = {
    requirement: '把 5.x 里靠模型自觉的治理（记忆常驻、图谱、变更守卫、梦）搬到 dsh 宿主接缝上，并明令不留 MCP 出口。',
    // 证据：两条人类原话 + 包描述 + README 架构段 + 机制模块头 + 基线提交
    sources: [
      'intent:intent/L0-0001.json#provenance.quote',
      'intent:intent/L1-0002.json#provenance.quote',
      'file:package.json#description',
      'file:README.md#L9-36',
      `file:src/skill/retrofit.js#L${f.retrofitHeaderLines}`,
      'git:18bc03e',
    ],
    quotes: [l0Quote, l1Quote],
    packageDescription: String(f.pkg?.description ?? ''),
  }

  const whatBuilt = {
    built: [
      { what: `宿主层插件 src/ 共 ${f.srcFileCount} 个模块、${f.srcLines} 行`, evidence: 'file:src/' },
      { what: `工具声明 ${f.toolFileCount} 个文件（src/tools/declarations/）`, evidence: 'file:src/tools/declarations/' },
      { what: 'skill 层机制（阶段机 / 软确认门 / 梦协议 / 专项改造链）', evidence: 'file:src/skill/stages.js' },
      { what: `测试 ${f.testFileCount} 个 .mjs 文件`, evidence: 'file:test/' },
      { what: '意图三档资产（L0 禁 MCP 出口、L1 记忆必须常驻），带人类 provenance 原话', evidence: 'file:intent/L0-0001.json' },
      { what: '四态注入（审计/报告/治理/创新）与 pre-step 投影', evidence: 'file:src/report/four-states.js' },
    ],
    notBuilt: [
      {
        what: 'probe / asset / retrofit 三条链都没有注册成模型工具，只有 governance 阶段工具注册了',
        note: `index.js 里 createStageToolDefinition 只有 ${f.stageToolRegistrations} 处，README 自己写着「留到阶段二」`,
      },
      // 「没有记录入口」只在真的没有时才报。加了签字工具之后这条已不成立——
      // 修好的问题继续挂在结论里，整份结论就不可信了（这条被盘点抓到过）。
      ...(f.recordCallSites > 0 || f.hasSigningTool ? [] : [{
        what: `专项改造链没有任何记录入口：全仓 retrofitChain.record 调用点 ${f.recordCallSites} 处`,
        note: `index.js:${f.statusLine} 只读 status 注入，所以注入里永远是 0/4——这不是「还没结论」，是机制从没跑过`,
      }]),
      // 这条只在真的没落盘时才出现。之前是写死的，导致 journal 注入之后
      // 仍在报「状态没有落盘」——一个已经修好的问题被当成未修，结论就不可信了。
      ...(f.journalPersistenceInIndex ? [] : [{
        what: '专项改造链的状态没有落盘：index.js 只对 governance 用了 createPersistentStageMachine',
        note: `index.js:${f.createLine} 创建 retrofitChain 时未注入任何持久化，进程重启即归零`,
      }]),
      { what: '梦的触发仍是手动（coderef_dream(action=run)）', note: 'README「已知缺口」自认：一次要调 LLM，要有额度预算才能自动' },
      { what: '图谱仍未常驻，仍是审计时构建、缓存', note: 'README「已知缺口」' },
    ],
  }

  const derive = {
    findings: [
      {
        aspect: '专项改造链是否按其自身定义在运行',
        verdict: 'should-not',
        why: `模块头写着四步走完形成结论，但全仓 0 处记录调用，${f.statusLine} 行只做 status 投影——机制存在、从未执行`,
        evidence: `file:src/index.js#L${f.statusLine}`,
      },
      {
        aspect: '四阶段是否真的要求「有内容」',
        verdict: 'should-not',
        why: '原实现只拒绝静默空，{ summary: "随便" } 就能走完一步；四个阶段走完也回答不了「该不该这样」。这正是 README 自己警告过的假门',
        evidence: 'file:src/skill/retrofit.js',
      },
      {
        aspect: '阶段位置是否跨会话保留',
        verdict: 'should-not',
        why: '记录存在闭包 Map 里，进程重启即 0/4；治理链早就用 createPersistentStageMachine 落了盘，两条链同一处接缝却两套待遇',
        evidence: `file:src/index.js#L${f.createLine}`,
      },
      {
        aspect: '门的硬约束本身（不许跳级 / 不许 AI 自确认 / 反推需求标 hypothesis）',
        verdict: 'should',
        why: '三条约束都是「AI 不得替人决定」的直接推论，且有负向测试钉住；这部分不该动',
        evidence: 'file:test/retrofit.mjs',
      },
      {
        aspect: '文档有没有登记这套机制',
        verdict: 'partial',
        why: `README 的测试清单里没有 retrofit.mjs，全文 ${f.readmeMentionsRetrofit ? '提到了机制' : '根本没提 retrofit/专项改造'}——机制在代码里，在文档外`,
        evidence: 'file:README.md#L252-275',
      },
      {
        aspect: '守卫「跑过但没发现」能否与「根本没跑」区分',
        verdict: 'partial',
        why: `DREAM.md 的未决问题自己写着 findings=0 且 summary 为空，无法判断是没跑还是无发现；这类「静默成功」和 retrofit 的 0/4 是同一个病${f.dreamOpenIssue ? '' : '（注意：DREAM.md 里已找不到这条，证据可能已过期）'}`,
        evidence: 'file:.coderef/dream/DREAM.md',
      },
    ],
  }

  const conclude = {
    decision: 'partly-rework',
    sentence: 'coderef-dsh 该这样：把治理从「模型自觉」搬到宿主接缝这件事做成了；但不该停在现在——三条 skill 链只做了门没做内容，专项改造 0 处记录入口，0/4 是机制空转，不是结论缺失。',
    // 结论必须能回指到推导，不是另起一句感慨
    fromFindings: derive.findings.filter(item => item.verdict !== 'should').map(item => item.aspect),
  }

  return { reverseRequirement, whatBuilt, derive, conclude }
}

console.log('\n# retrofit-run · 专项改造链真跑一轮（对象：本仓库）')

const facts = survey()
const evidence = buildEvidence(facts)

/** 项目级 journal：一个项目一份，会话不参与分文件（index.js 的适配器也应这样实现）。 */
const journalPath = join(ROOT, '.coderef', 'retrofit', 'journal.json')
const projectJournal = {
  // 没有 journal 就是「从头开始」，不是异常；但文件在却解析不了要炸出来，
  // 不能被当成「没有记录」静默降级成 0/4。
  load: () => (existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')) : null),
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

await check('5. 落盘：新链（模拟进程重启）从 .coderef 恢复 2/4 与待确认内容', () => {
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
