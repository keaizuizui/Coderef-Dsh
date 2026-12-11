/**
 * 专项改造链测试的自治夹具。
 *
 * 背景：retrofit-run / retrofit-visible 过去直接读 `.coderef/` 下的运行时产物，
 * 这些目录不入库，新鲜 clone 上必然 ENOENT。本 helper 把可注入的东西都变成
 * 「磁盘有就读磁盘、没有就按最小夹具注入」：
 *   - DREAM.md：只用于一条 finding 的证据，缺失时用明确标注的夹具文本；
 *   - journal：测试自建状态（内容仍来自仓库里入库的 intent / src / README），
 *     retrofit-visible 独立运行时也能得到完整的 2/4 + 待确认状态。
 *
 * 夹具的目标不是放松断言，而是让断言在新鲜 clone 上仍有真实可核验的输入：
 * 六条 finding、3/2/1 分布、签字门、内容契约全部照旧。
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { createStageMachine } from '../../src/skill/stages.js'
import { createRetrofitChain, RETROFIT_STAGES } from '../../src/skill/retrofit.js'

const silent = { debug() {}, info() {}, warn() {} }

/** 梦境文件的最小夹具：保留测试真正需要的那条事实，并明确标注来源。 */
export const DREAM_FIXTURE = [
  '# 梦（测试夹具）',
  '',
  '> 新鲜 clone 没有 `.coderef/dream/DREAM.md`；本内容由 test/helpers/retrofit-fixture.mjs 注入，仅用于让测试自洽，不代表项目真实产物。',
  '',
  '## 未决问题',
  '- findings=0，summary 为空：跑过但没发现，与根本没跑，无法区分。',
  '',
].join('\n')

/**
 * 读文本；缺文件只认 ENOENT，并回退到调用方给的夹具，其他故障照常抛。
 * @param {string} absPath
 * @param {string} fixtureText
 * @returns {{ text: string, source: 'disk' | 'fixture' }}
 */
export function readTextOrFixture(absPath, fixtureText) {
  try {
    return { text: readFileSync(absPath, 'utf8'), source: 'disk' }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { text: fixtureText, source: 'fixture' }
  }
}

/**
 * 读 journal；缺文件走夹具，文件存在但 JSON 坏掉照常抛（不能被当成「没跑过」）。
 * @param {string} absPath
 * @param {any | (() => any)} fallback
 * @returns {{ state: any, source: 'disk' | 'fixture' }}
 */
export function loadJournalOrFixture(absPath, fallback) {
  try {
    return { state: JSON.parse(readFileSync(absPath, 'utf8')), source: 'disk' }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    const state = typeof fallback === 'function' ? fallback() : fallback
    return { state, source: 'fixture' }
  }
}

/**
 * 磁盘事实：入库文件全部现算；唯一未入库的 DREAM.md 走 readTextOrFixture。
 * @param {string} root 仓库根（mods/coderef-dsh）
 * @returns {Record<string, any>}
 */
export function survey(root) {
  const readText = rel => readFileSync(join(root, rel), 'utf8')
  const countOf = (text, needle) => text.split(needle).length - 1
  const lineOf = (text, needle) => {
    const index = text.indexOf(needle)
    return index < 0 ? 0 : text.slice(0, index).split('\n').length
  }

  const srcFiles = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) srcFiles.push(full)
    }
  }
  walk(join(root, 'src'))
  const srcLines = srcFiles.reduce((sum, file) => sum + readFileSync(file, 'utf8').split('\n').length, 0)
  const testFiles = readdirSync(join(root, 'test')).filter(name => name.endsWith('.mjs'))
  const toolFiles = readdirSync(join(root, 'src', 'tools', 'declarations')).filter(name => name.endsWith('.js'))
  const indexText = readText('src/index.js')
  const readme = readText('README.md')
  const retrofitText = readText('src/skill/retrofit.js')
  const dreamRead = readTextOrFixture(join(root, '.coderef', 'dream', 'DREAM.md'), DREAM_FIXTURE)
  const dream = dreamRead.text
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
    dreamSource: dreamRead.source,
    l0,
    l1,
    pkg,
    // 两类「记录入口」都要数：retrofitChain.record 直接调用，以及签字工具里
    // 持有的那份链（变量名不是 retrofitChain）的 .record(draft.stage ...)。
    recordCallSites: srcFiles.reduce(
      (sum, file) => sum + countOf(readFileSync(file, 'utf8'), 'retrofitChain.record') + countOf(readFileSync(file, 'utf8'), '.record(draft.stage'),
      0,
    ),
    hasSigningTool: readdirSync(join(root, 'src', 'tools', 'declarations')).includes('retrofit-sign.js'),
    statusLine: lineOf(indexText, 'retrofitChain.status('),
    createLine: lineOf(indexText, 'createRetrofitChain('),
    stageToolRegistrations: countOf(indexText, 'createStageToolDefinition({'),
    readmeMentionsRetrofit: /retrofit|专项改造|存量改造/.test(readme),
    readmeTestListHasRetrofit: /retrofit\.mjs/.test(readme),
    journalPersistenceInIndex: /createRetrofitJournal/.test(indexText),
    dreamOpenIssue: /findings=0/.test(dream),
    retrofitHeaderLines: lineOf(retrofitText, '存量项目专项改造链'),
  }
}

/**
 * 四阶段证据；字段与 src/skill/retrofit.js 的 RETROFIT_CONTENT 对齐。
 * 全部由 survey() 的入库文件现算结果推导，没有一条是凭空写的。
 * @param {Record<string, any>} f
 */
export function buildEvidence(f) {
  const l0Quote = String(f.l0?.provenance?.quote ?? '')
  const l1Quote = String(f.l1?.provenance?.quote ?? '')
  assert.ok(l0Quote.length > 0, '找不到 intent/L0-0001.json 的人类原话，第①步无法反推')
  assert.ok(l1Quote.length > 0, '找不到 intent/L1-0002.json 的人类原话，第②步无法反推')

  const reverseRequirement = {
    requirement: '把 5.x 里靠模型自觉的治理（记忆常驻、图谱、变更守卫、梦）搬到 dsh 宿主接缝上，并明令不留 MCP 出口。',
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
      ...(f.recordCallSites > 0 || f.hasSigningTool ? [] : [{
        what: `专项改造链没有任何记录入口：全仓 retrofitChain.record 调用点 ${f.recordCallSites} 处`,
        note: `index.js:${f.statusLine} 只读 status 注入，所以注入里永远是 0/4——这不是「还没结论」，是机制从没跑过`,
      }]),
      ...(f.journalPersistenceInIndex ? [] : [{
        what: '专项改造链的状态没有落盘：index.js 只对 governance 用了 createPersistentStageMachine',
        note: `index.js:${f.createLine} 创建 retrofitChain 时未注入任何持久化，进程重启即归零`,
      }]),
      { what: '梦的触发仍是手动（coderef_dream(action=run)）', note: 'README「已知缺口」自认：一次要调 LLM，要有额度预算才能自动' },
      { what: '图谱仍未常驻，仍是审计时构建、缓存', note: 'README「已知缺口」' },
    ],
  }

  const dreamWhy = f.dreamSource === 'fixture'
    ? '夹具（新鲜 clone 缺 .coderef/dream/DREAM.md）按最小产物模拟：findings=0 且 summary 为空，无法判断是没跑还是无发现；这类「静默成功」和 retrofit 的 0/4 是同一个病'
    : `DREAM.md 的未决问题自己写着 findings=0 且 summary 为空，无法判断是没跑还是无发现；这类「静默成功」和 retrofit 的 0/4 是同一个病${f.dreamOpenIssue ? '' : '（注意：DREAM.md 里已找不到这条，证据可能已过期）'}`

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
        why: dreamWhy,
        evidence: f.dreamSource === 'fixture' ? 'file:.coderef/dream/DREAM.md（测试夹具）' : 'file:.coderef/dream/DREAM.md',
      },
    ],
  }

  const conclude = {
    decision: 'partly-rework',
    sentence: 'coderef-dsh 该这样：把治理从「模型自觉」搬到宿主接缝这件事做成了；但不该停在现在——三条 skill 链只做了门没做内容，专项改造 0 处记录入口，0/4 是机制空转，不是结论缺失。',
    fromFindings: derive.findings.filter(item => item.verdict !== 'should').map(item => item.aspect),
  }

  return { reverseRequirement, whatBuilt, derive, conclude }
}

/**
 * 用入库文件现算出的证据造一份「2/4 + 待确认」状态，供 retrofit-visible 独立运行。
 * 不写工作区，不碰任何未入库产物。
 * @param {string} root
 */
export function buildFixtureState(root) {
  const facts = survey(root)
  const evidence = buildEvidence(facts)
  const chain = createRetrofitChain({
    stages: createStageMachine({ stages: RETROFIT_STAGES }),
    log: silent,
    contentContract: true,
  })
  const first = chain.record('reverse-requirement', evidence.reverseRequirement, 'fixture')
  const second = chain.record('what-built', evidence.whatBuilt, 'fixture')
  const waiting = chain.record('derive', evidence.derive, 'fixture')
  assert.equal(first.ok, true, `夹具第①步失败：${first.reason}`)
  assert.equal(second.ok, true, `夹具第②步失败：${second.reason}`)
  assert.equal(waiting.ok, false, '夹具第③步应停在待确认，不能被 AI 自签')
  return { state: chain.status('fixture'), facts, evidence }
}
