/**
 * 父工作区自动下探子项目后「同一份人话报告只用一个项目根」的回归（issue #24）。
 *
 * 场景：会话工作区是父目录 A（自己没审计产物），下一层只有子项目 B 有
 * `.coderef/audit_findings_*.json` 与 `scorecard.json`。
 * 旧行为：技术 findings / freshness 来自 B，架构分项与「项目：」却来自 A，
 * 同一页同时出现「A 的证据不足」与「B 的 12 个文件」。
 * 现在：probe 暴露生效根 activeRoot()，记分卡分项、架构健康分、误报登记、
 * meta.project、报告写入路径与页面标注全部切到 B；A 自己有产物时不下探、全部用 A。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, createScorecardRefresher } from '../src/index.js'
import { createPlainReportWriter } from '../src/report/plain-page.js'
import { createReportProbe } from '../src/resident/report-probe.js'
import { reportToolSpec } from '../src/tools/declarations/report.js'
import { createKernelTool } from '../src/tools/factory.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const quiet = { warn() {}, info() {}, debug() {} }

const base = mkdtempSync(join(tmpdir(), 'coderef-child-root-'))
process.on('exit', () => rmSync(base, { recursive: true, force: true }))

const pad = n => String(n).padStart(2, '0')
/** 本地时钟文本（与内核 scan_ts 同形）。 */
function localTs(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
/** 记分卡 generated_at：带固定 +08:00，与 scan_ts（本地墙钟）同口径比较。 */
function genTs(ms) {
  return `${localTs(ms).replace(' ', 'T')}+08:00`
}

const NOW = Date.now()
const SCAN_B = localTs(NOW - 2 * 3600_000)
const GEN_B = genTs(NOW - 30 * 60_000)
/** 页面 freshness 显示到分钟。 */
const CLOCK_B = SCAN_B.slice(0, 16)

/** 写一份真实形状的审计产物。 */
function writeAudit(root, { totalFiles, scanTs, findings, mtimeSec }) {
  mkdirSync(join(root, '.coderef'), { recursive: true })
  const file = join(root, '.coderef', 'audit_findings_test.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    scan_ts: scanTs,
    kg_built_at: scanTs,
    total_files: totalFiles,
    total_lines: 100,
    scope_text: `分析 ${totalFiles} 个代码文件`,
    findings,
  }), 'utf8')
  if (typeof mtimeSec === 'number') utimesSync(file, mtimeSec, mtimeSec)
}

/** 写一份内核记分卡：五个维度都有分，页面就能看出到底是哪个项目的架构。 */
function writeScorecard(root, { generatedAt, scores, marker, unknown = false }) {
  mkdirSync(join(root, '.coderef'), { recursive: true })
  const ids = [['structure', 'structure'], ['alignment', 'alignment'], ['findings', 'audit'], ['governance', 'governance'], ['docs', 'docs']]
  const dimensions = ids.map(([id, key]) => (unknown
    ? { id, score: null, status: 'unknown', reason: `${marker}证据不足` }
    : { id, score: scores[key], status: 'ok', reason: '' }))
  writeFileSync(join(root, '.coderef', 'scorecard.json'), JSON.stringify({
    version: 1,
    generated_at: generatedAt,
    dimensions,
  }, null, 2), 'utf8')
}

/** 子项目 B 的固定夹具：12 个文件、一条带专属标题的问题、五个维度全有分。 */
function fixtureChildB(root) {
  writeAudit(root, {
    totalFiles: 12,
    scanTs: SCAN_B,
    findings: [
      { severity: 'medium', tier: 'medium', kind: 'bug', title: 'B专属问题：子项目里的空指针', file_path: 'src/b.js', suggestion: '先判空再调用' },
      { severity: 'low', tier: 'low', kind: 'style', title: 'B专属建议：命名统一', file_path: 'src/b.js', suggestion: '统一命名' },
    ],
  })
  writeScorecard(root, {
    generatedAt: GEN_B,
    scores: { structure: 91, alignment: 82, audit: 73, governance: 64, docs: 55 },
  })
}

/** 直接按 index.js 的接线方式造 writer：root 取探针生效根，架构健康分也只在 B 时给 B 的。 */
function writerFor(probe, { bRoot, aHealth = '父目录 A 专属健康评语', bHealth = '子项目 B 专属健康评语' } = {}) {
  return createPlainReportWriter({
    projectRoot: () => probe.activeRoot(),
    probe,
    chains: () => ({}),
    archData: () => ({
      health: probe.activeRoot() === bRoot
        ? { ok: true, score: 77, score_label: bHealth }
        : { ok: true, score: 11, score_label: aHealth },
      askHuman: true,
    }),
    log: quiet,
  })
}

const pageOf = root => join(root, '.coderef', 'report', 'plain', 'index.html')
const mdOf = root => join(root, '.coderef', 'report', 'plain', 'index.md')
function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

// ───────────────────────────────────────────────────────────────────────────
// 1. 探针：下探到 B 后暴露生效根；无会话仍退回配置根
// ───────────────────────────────────────────────────────────────────────────

const unitBase = join(base, 'unit-1')
const configRoot = join(unitBase, 'config-root')
const parentA = join(unitBase, 'workspace-a')
const childB = join(parentA, 'proj-b')
mkdirSync(configRoot, { recursive: true })
mkdirSync(parentA, { recursive: true })
writeAudit(configRoot, {
  totalFiles: 3,
  scanTs: SCAN_B,
  findings: [{ severity: 'low', tier: 'low', kind: 'style', title: '配置根自己的小问题', suggestion: '整理' }],
})
fixtureChildB(childB)

const probe = createReportProbe({
  projectRoot: configRoot,
  sessionRoot: id => (id === 's-parent' ? { root: parentA, source: 'session' } : { root: configRoot, source: 'config' }),
  log: quiet,
})

await check('父目录工作区：探针自动定位子项目 B，activeRoot()=B、activeChild()=子项目名，摘要标明 B', () => {
  const line = probe.refresh('s-parent')
  assert.match(line, /审计 12 文件/)
  assert.match(line, /自动定位子项目 proj-b/)
  assert.equal(probe.status().totalFiles, 12)
  assert.equal(probe.activeRoot(), childB, '生效根必须是子项目 B，不能仍是父目录 A')
  assert.equal(probe.activeChild(), 'proj-b')
  assert.ok(probe.status().path.startsWith(childB), `findings 必须来自 B，实际：${probe.status().path}`)
  assert.equal(existsSync(join(parentA, '.coderef', 'audit_findings_test.json')), false, '探针只读，不得在父目录写产物')
  assert.equal(existsSync(pageOf(parentA)), false, '不得把报告写到父目录 A')
})

await check('不带会话 id：仍退回配置根，不触发下探', () => {
  const line = probe.refresh()
  assert.match(line, /审计 3 文件/)
  assert.doesNotMatch(line, /自动定位子项目/)
  assert.equal(probe.activeRoot(), configRoot)
  assert.equal(probe.activeChild(), '')
})

// ───────────────────────────────────────────────────────────────────────────
// 2. 父根 A 无任何架构产物：报告页的每一部分都来自 B 且互相一致
// ───────────────────────────────────────────────────────────────────────────

await check('父根 A 无产物时：meta.project / 架构分项 / 技术 findings / freshness 全部来自 B，页面标明报告对象是 B', () => {
  probe.refresh('s-parent')
  const writer = writerFor(probe, { bRoot: childB })
  const made = writer.regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  assert.equal(made.path, pageOf(childB), '报告写入路径必须切到 B（方案 A）')
  assert.equal(existsSync(pageOf(parentA)), false, 'A 下不得留下报告页')
  assert.equal(existsSync(mdOf(childB)), true, 'markdown 也写在 B')

  const html = readText(pageOf(childB))
  const md = readText(mdOf(childB))

  // 项目：必须是 B，不是父目录 A
  assert.ok(html.includes(`项目：${childB}</blockquote>`), '页头「项目」应为子项目 B')
  assert.equal(html.includes(`项目：${parentA}</blockquote>`), false, '不得标成父目录 A')
  assert.ok(md.includes(`报告对象：${childB}`), 'markdown 应写明报告对象是 B')

  // 架构分项：来自 B 的 scorecard（91/82/73/64/55），不是 A 的「证据不足」
  assert.ok(html.includes('这次拿到 91 分，属于好'), '代码结构分项应来自 B 的 scorecard')
  assert.ok(html.includes('这次拿到 73 分，算一般'), '问题发现分项应来自 B 的 scorecard')
  assert.ok(html.includes('这次只拿到 55 分，偏低'), '文档覆盖分项应来自 B 的 scorecard')
  assert.equal(html.includes('证据不足'), false, 'B 五个维度都有分，不应再出现 A 的「证据不足」')
  assert.equal(md.includes('证据不足'), false)

  // 架构健康分：只能出现 B 的（77 分），不能出现 A 的（11 分）
  assert.ok(html.includes('这次拿到 77 分'), '健康分应取自生效根 B')
  assert.equal(html.includes('这次拿到 11 分'), false, '不得混入父目录 A 的健康分')

  // 技术 findings 与新鲜度：都来自 B
  assert.ok(html.includes('这次检查了 12 个文件'), '技术汇报应是 B 的 12 个文件')
  assert.ok(html.includes('B专属问题'), '技术汇报应包含 B 的 findings')
  assert.ok(md.includes('B专属问题'))
  assert.ok(html.includes(CLOCK_B), `freshness 应取 B 的 scanTs（${CLOCK_B}）`)

  // 页面与状态都要标明实际报告对象是 B
  assert.ok(html.includes('本页报告对象'), '页面应有报告对象标注')
  assert.ok(html.includes('自动定位到子项目「proj-b」'), '页面应说明是自动定位到的子项目')
  assert.ok(html.includes('会话工作区是父目录'), '页面应说明会话工作区是父目录')
  assert.ok(md.includes('已自动定位到子项目「proj-b」'), 'markdown 同样要标注实际报告对象')
})

await check('生成后探针的报告页链接指向 B；再生成一次保持幂等不重写', () => {
  const line = probe.refresh('s-parent')
  assert.equal(probe.status().htmlPath, pageOf(childB), '侧栏报告页路径必须指向实际报告对象 B')
  assert.doesNotMatch(line, /报告页还没生成|报告页可能已过期/)
  assert.match(line, /自动定位子项目 proj-b/)

  const again = writerFor(probe, { bRoot: childB }).regenerate()
  assert.equal(again.ok, true)
  assert.equal(again.skipped, true, '同样的输入（含子项目标注）应识别为已生成，不重复写')
  assert.equal(again.path, pageOf(childB))
})

// ───────────────────────────────────────────────────────────────────────────
// 2b. B 还没有 scorecard：刷新器必须按生效根 B 去重算，不能把父根 A 的记分卡当成 B 的
// ───────────────────────────────────────────────────────────────────────────

const unit4 = join(base, 'unit-4')
const parent4 = join(unit4, 'workspace')
const child4 = join(parent4, 'proj-b')
mkdirSync(parent4, { recursive: true })
// 父根 A 留一份自己的旧记分卡（证据不足），B 一开始只有 findings、没有 scorecard
writeScorecard(parent4, { generatedAt: GEN_B, marker: 'A记分卡专属：', unknown: true })
writeAudit(child4, {
  totalFiles: 12,
  scanTs: SCAN_B,
  findings: [{ severity: 'medium', tier: 'medium', kind: 'bug', title: 'B专属问题：子项目里的空指针', file_path: 'src/b.js', suggestion: '先判空再调用' }],
})

const probe4 = createReportProbe({
  projectRoot: parent4,
  sessionRoot: () => ({ root: parent4, source: 'session' }),
  log: quiet,
})

await check('B 缺 scorecard 时：刷新器以 B 为 project_path 补算，A 的旧记分卡不被当成 B 的架构结论', async () => {
  probe4.refresh('s-parent')
  assert.equal(probe4.activeRoot(), child4)
  assert.equal(existsSync(join(child4, '.coderef', 'scorecard.json')), false, 'B 初始没有 scorecard')

  const calls = []
  const backend = {
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'coderef_interpret' && args?.action === 'scorecard') {
        writeScorecard(args.project_path, {
          generatedAt: GEN_B,
          scores: { structure: 88, alignment: 77, audit: 66, governance: 55, docs: 44 },
        })
        return { ok: true }
      }
      return { ok: false, error: '未预期调用' }
    },
  }
  const refresher = createScorecardRefresher({
    projectRoot: () => probe4.activeRoot(),
    backend,
    autoAudit: true,
    scanTs: () => {
      const st = probe4.status()
      return st?.available === true ? String(st.scanTs ?? '') : ''
    },
    log: quiet,
  })
  const result = await refresher.refresh()
  assert.equal(result.status, 'refreshed', `记分卡应被刷新：${JSON.stringify(result)}`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.project_path, child4, '内核补算记分卡必须针对 B，不能针对父目录 A')
  assert.equal(existsSync(join(child4, '.coderef', 'scorecard.json')), true, 'B 的 scorecard 应落盘在 B')

  const made = writerFor(probe4, { bRoot: child4 }).regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  assert.equal(made.path, pageOf(child4))
  const html = readText(pageOf(child4))
  assert.ok(html.includes('这次拿到 88 分，属于好'), '应读到刚为 B 生成的 scorecard')
  assert.equal(html.includes('A记分卡专属'), false, 'A 的旧记分卡不能被当成 B 的架构分项')
})

// ───────────────────────────────────────────────────────────────────────────
// 3. 父根 A 残留自己的 scorecard（但没有 findings）：仍下探 B，且不采用 A 的记分卡
// ───────────────────────────────────────────────────────────────────────────

const unit2 = join(base, 'unit-2')
const parent2 = join(unit2, 'workspace')
const child2 = join(parent2, 'proj-b')
writeScorecard(parent2, { generatedAt: GEN_B, marker: 'A记分卡专属：', unknown: true })
fixtureChildB(child2)

const probe2 = createReportProbe({
  projectRoot: parent2,
  sessionRoot: () => ({ root: parent2, source: 'session' }),
  log: quiet,
})

await check('父根 A 只有自己的旧 scorecard（无 findings）：仍下探 B，架构分项取 B 的而不是 A 的', () => {
  const line = probe2.refresh('s-parent')
  assert.match(line, /自动定位子项目 proj-b/)
  assert.equal(probe2.activeRoot(), child2)
  const made = writerFor(probe2, { bRoot: child2 }).regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  assert.equal(made.path, pageOf(child2))
  const html = readText(pageOf(child2))
  assert.ok(html.includes('这次拿到 91 分，属于好'), '必须采用 B 的记分卡')
  assert.equal(html.includes('A记分卡专属'), false, 'A 的 scorecard 不得被当成 B 的架构分项')
  assert.equal(html.includes('证据不足'), false)
  assert.equal(existsSync(pageOf(parent2)), false, '不得写到父目录 A')
})

// ───────────────────────────────────────────────────────────────────────────
// 4. 回归：父目录 A 自己就有审计产物 → 不下探，全部用 A（子目录干扰不生效）
// ───────────────────────────────────────────────────────────────────────────

const unit3 = join(base, 'unit-3')
const ownA = join(unit3, 'own-project')
const decoyChild = join(ownA, 'child-decoy')
const SCAN_OWN = localTs(NOW - 90 * 60_000)
mkdirSync(ownA, { recursive: true })
writeAudit(ownA, {
  totalFiles: 5,
  scanTs: SCAN_OWN,
  findings: [
    { severity: 'low', tier: 'low', kind: 'style', title: 'OWN专属问题：本项目的建议', file_path: 'src/a.js', suggestion: '整理一下' },
  ],
})
writeScorecard(ownA, {
  generatedAt: genTs(NOW - 20 * 60_000),
  scores: { structure: 84, alignment: 71, audit: 62, governance: 93, docs: 88 },
})
// 子目录放一份更「新」、更多问题的产物当干扰：A 自己有产物时不该被它盖掉。
writeAudit(decoyChild, {
  totalFiles: 99,
  scanTs: SCAN_B,
  findings: [{ severity: 'high', tier: 'high', kind: 'bug', title: '子项目专属干扰问题', file_path: 'src/c.js', suggestion: '不该出现' }],
  mtimeSec: Math.floor((NOW - 60_000) / 1000),
})
writeScorecard(decoyChild, {
  generatedAt: GEN_B,
  scores: { structure: 12, alignment: 22, audit: 32, governance: 42, docs: 52 },
})

const probe3 = createReportProbe({
  projectRoot: ownA,
  sessionRoot: () => ({ root: ownA, source: 'session' }),
  log: quiet,
})

await check('A 自己有产物时不下探：生效根仍是 A，findings/架构/路径全部来自 A，子目录干扰不生效', () => {
  const line = probe3.refresh('s-own')
  assert.match(line, /审计 5 文件/)
  assert.doesNotMatch(line, /自动定位子项目/)
  assert.equal(probe3.activeRoot(), ownA)
  assert.equal(probe3.activeChild(), '')
  assert.equal(probe3.status().totalFiles, 5)
  assert.ok(probe3.status().path.startsWith(ownA), `findings 应来自 A，实际：${probe3.status().path}`)

  const made = writerFor(probe3, { bRoot: decoyChild }).regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  assert.equal(made.path, pageOf(ownA), '报告应写在 A 自己目录下')
  assert.equal(existsSync(pageOf(decoyChild)), false, '不得写到子目录')

  const html = readText(pageOf(ownA))
  assert.ok(html.includes(`项目：${ownA}</blockquote>`))
  assert.ok(html.includes('OWN专属问题'))
  assert.ok(html.includes('这次检查了 5 个文件'))
  assert.ok(html.includes(SCAN_OWN.slice(0, 16)), 'freshness 应是 A 自己的 scanTs')
  assert.ok(html.includes('这次拿到 84 分，算一般'), '架构分项应来自 A 自己的 scorecard')
  assert.ok(html.includes('这次拿到 93 分，属于好'))
  assert.equal(html.includes('子项目专属干扰问题'), false, '不得混入子目录 findings')
  assert.equal(html.includes('这次只拿到 52 分'), false, '不得混入子目录 scorecard')
  assert.equal(html.includes('自动定位到子项目'), false, '未下探时页面不应出现子项目标注')
  assert.equal(html.includes('本页报告对象'), false)
})

// ───────────────────────────────────────────────────────────────────────────
// 5. 真实 apply 集成：index.js 的 probe / refresher / archCache / writer 全部跟随生效根
// ───────────────────────────────────────────────────────────────────────────

const hostRoot = join(base, 'host-config-root')
mkdirSync(hostRoot, { recursive: true })

const intParent = join(base, 'int-parent')
const intChild = join(intParent, 'proj-b')
mkdirSync(intParent, { recursive: true })
fixtureChildB(intChild)

const intOwn = join(base, 'int-own')
const intDecoy = join(intOwn, 'child-decoy')
mkdirSync(intOwn, { recursive: true })
writeAudit(intOwn, {
  totalFiles: 5,
  scanTs: SCAN_OWN,
  findings: [{ severity: 'low', tier: 'low', kind: 'style', title: 'OWN专属问题：本项目的建议', file_path: 'src/a.js', suggestion: '整理一下' }],
})
writeScorecard(intOwn, {
  generatedAt: genTs(NOW - 20 * 60_000),
  scores: { structure: 84, alignment: 71, audit: 62, governance: 93, docs: 88 },
})
writeAudit(intDecoy, {
  totalFiles: 99,
  scanTs: SCAN_B,
  findings: [{ severity: 'high', tier: 'high', kind: 'bug', title: '子项目专属干扰问题', file_path: 'src/c.js', suggestion: '不该出现' }],
  mtimeSec: Math.floor((NOW - 60_000) / 1000),
})
writeScorecard(intDecoy, {
  generatedAt: GEN_B,
  scores: { structure: 12, alignment: 22, audit: 32, governance: 42, docs: 52 },
})

const cleanup = []
function fakeHost() {
  const registered = []
  const listeners = []
  const disposers = []
  // 不带 ctx.get：模拟测试宿主，apply() 会返回测试用的状态对象（含 reportRoot 解析器）。
  const ctx = {
    tools: { guard() {}, register: def => { registered.push(def); return () => {} } },
    on: (event, handler) => { listeners.push({ event, handler }) },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    sessions: {
      get(id) {
        if (id === 'session-parent') return { header: { cwd: intParent } }
        if (id === 'session-own') return { header: { cwd: intOwn } }
        return undefined
      },
    },
  }
  cleanup.push(() => { for (const dispose of [...disposers].reverse()) dispose() })
  return { ctx, listeners }
}

/** 假 backend + coderef_report 声明：验证工具渲染出的人话报告路径是否指向实际报告对象。 */
async function reportToolText({ projectRoot, reportRoot, args = {} }) {
  const calls = []
  const backend = {
    available: true,
    async call(name, callArgs) {
      calls.push({ name, args: callArgs })
      // 技术报告按内核收到 project_path 落盘：响应里的 index 必须与同一请求的生效根同项目。
      const root = callArgs.project_path
      const index = join(root, '.coderef', 'report', 'html', 'index.html')
      return { ok: true, index, files: [index], auto_evals: [] }
    },
  }
  const tool = createKernelTool(reportToolSpec({ backend, projectRoot, reportRoot }))
  const outcome = await tool.call(args)
  assert.equal(outcome.isError, false, outcome.error?.message ?? '')
  return { text: outcome.content[0].text, calls }
}

async function waitForPage(path) {
  const deadline = Date.now() + 8000
  let content = ''
  while (Date.now() < deadline) {
    content = readText(path)
    if (content.includes('coderef-plain-report')) return content
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return content
}

const host = fakeHost()
const api = await apply(host.ctx, {
  projectRoot: hostRoot,
  intentDir: join(ROOT, 'intent'),
  kernelCwd: NO_KERNEL,
  graph: false,
  resident: false,
  governance: false,
  autoBaseline: false,
  memory: false,
})
const preStep = host.listeners.find(entry => entry.event === 'agent/pre-step').handler
const runTurn = async (sessionId, turn) => {
  const payload = {
    agent: { session: { id: sessionId } },
    turn,
    step: 1,
    signal: { aborted: false },
  }
  const decision = await preStep(payload, async () => ({ kind: 'continue', messages: [] }))
  return (decision.messages ?? [])
    .map(message => (message.content ?? []).map(part => part.text ?? '').join(''))
    .join('\n')
}

await check('apply 集成：会话工作区是父目录 A 时，报告页落到 B 且只讲 B；侧栏路径也指向 B', async () => {
  const text = await runTurn('session-parent', 1)
  const html = await waitForPage(pageOf(intChild))
  assert.match(html, /coderef-plain-report/, 'B 的报告页应被真实生成')
  assert.ok(html.includes('这次检查了 12 个文件'), '技术数据来自 B')
  assert.ok(html.includes('B专属问题'))
  assert.ok(html.includes('这次拿到 91 分，属于好'), '架构分项来自 B，而不是 A 的证据不足')
  assert.equal(html.includes('证据不足'), false, '不能出现 A 的架构「证据不足」+ B 的技术数据')
  assert.ok(html.includes(`项目：${intChild}</blockquote>`))
  assert.equal(html.includes(`项目：${intParent}</blockquote>`), false)
  assert.ok(html.includes('本页报告对象') && html.includes('自动定位到子项目「proj-b」'), '页面应标明实际报告对象是 B')
  assert.ok(html.includes(CLOCK_B), 'freshness 来自 B 的 scanTs')
  assert.equal(existsSync(pageOf(intParent)), false, '不得写到父目录 A')

  assert.match(text, /人话报告｜.*看了 12 个文件/, '四态报告态应是 B 的 12 个文件')
  assert.ok(text.includes(`报告页：${pageOf(intChild)}`), `侧栏报告页路径应指向 B，实际注入：${text}`)
  assert.ok(!text.includes(`报告页：${pageOf(intParent)}`), '不得指向 A 的报告页')
  assert.doesNotMatch(text, /看了 99 个文件/)

  // coderef_report 读取人话报告页也必须按生效根 B：不能再报「人话报告尚未生成」。
  assert.equal(typeof api?.reportRoot, 'function', 'index.js 应向报告工具提供生效根解析器')
  assert.equal(api.reportRoot(), intChild, '报告工具读取入口的生效根应自动定位到 B')
  const { text: reportText, calls: reportCalls } = await reportToolText({ projectRoot: () => intParent, reportRoot: () => api.reportRoot() })
  assert.equal(reportCalls[0].args.project_path, intChild, '内核生成技术报告也必须针对 B，不能父根 A 生成、B 处读人话报告')
  assert.ok(reportText.includes(`人话报告（用户入口）：${pageOf(intChild)}`), `coderef_report 应读到 B 的报告页，实际：${reportText}`)
  assert.ok(reportText.includes(`项目评估台已生成（技术深挖页）：${join(intChild, '.coderef', 'report', 'html', 'index.html')}`), '技术报告与人话报告应指向同一项目 B')
  assert.ok(!reportText.includes(join(intParent, '.coderef')), `响应里不应混入父根 A 的产物路径：${reportText}`)
  assert.doesNotMatch(reportText, /人话报告尚未生成/)
})

await check('apply 集成回归：会话工作区 A 自己有产物时不下探，报告与四态都用 A', async () => {
  const text = await runTurn('session-own', 2)
  const html = await waitForPage(pageOf(intOwn))
  assert.match(html, /coderef-plain-report/)
  assert.ok(html.includes('这次检查了 5 个文件'))
  assert.ok(html.includes('OWN专属问题'))
  assert.ok(html.includes('这次拿到 84 分，算一般'))
  assert.equal(html.includes('子项目专属干扰问题'), false)
  assert.equal(html.includes('自动定位到子项目'), false)
  assert.equal(existsSync(pageOf(intDecoy)), false)

  assert.match(text, /人话报告｜.*看了 5 个文件/)
  assert.doesNotMatch(text, /看了 99 个文件/)
  assert.ok(text.includes(`报告页：${pageOf(intOwn)}`))

  // 回归：A 自己有产物/报告时，coderef_report 仍读 A 的报告页，不能被下探到子目录干扰。
  assert.equal(api.reportRoot(), intOwn, 'A 自己有审计产物时生效根应保持 A')
  const { text: reportText, calls: reportCalls } = await reportToolText({ projectRoot: () => intOwn, reportRoot: () => api.reportRoot() })
  assert.equal(reportCalls[0].args.project_path, intOwn, 'A 自己有产物时内核 project_path 就是 A')
  assert.ok(reportText.includes(`人话报告（用户入口）：${pageOf(intOwn)}`), `coderef_report 应读到 A 的报告页，实际：${reportText}`)
  assert.ok(!reportText.includes(pageOf(intChild)), '不得读取 B 的报告页')
  assert.doesNotMatch(reportText, /人话报告尚未生成/)
})

process.on('exit', () => {
  for (const dispose of cleanup.reverse()) {
    try { dispose() } catch { /* 清理失败不掩盖断言 */ }
  }
})

console.log(`\n  ${passed} checks passed`)
