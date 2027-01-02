/**
 * 「成果清单」只读路由（GET /plugin/coderef/artifacts）的 Host 侧测试。
 *
 * 重点：
 *   1. 全缺 → ok:true 且 8 条全 missing，不伪造 path/updatedAt/数量；
 *   2. 部分存在 → 状态/updatedAt/items/meta/actions 与真实文件一致，counts 自洽；
 *   3. 损坏 JSON → partial，summary/meta 如实说读不出，不编数字；
 *   4. ?session= 按会话根解析，解析不到退回配置根并带 rootReason；
 *   5. 只读：写方法 405、根缺失/异常 500、整轮请求前后目录快照完全一致。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  ARTIFACTS_ROUTE_PATH, createArtifactsRouteHandler, registerArtifactsRoute,
} from '../src/artifacts/route.js'
import { ARTIFACT_ORDER, collectArtifacts } from '../src/artifacts/collect.js'
import { createSessionRootResolver } from '../src/workspace-root.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const tempDirs = []
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ }
  }
})

/** 写文件并可选设置 mtime。 */
function put(root, rel, content, mtime = null) {
  const file = join(root, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  if (mtime !== null) utimesSync(file, mtime, mtime)
  return file
}

/** 业务画布 HTML（能被 canvas/manifest 解析成 board）。 */
function canvasHtml({ title = '业务画布', boards = 2, cards = 5 } = {}) {
  const data = {
    version: 1,
    mode: 'declared',
    title,
    boards: Array.from({ length: boards }, (_, i) => ({ id: `b${i}` })),
    cards: Array.from({ length: cards }, (_, i) => ({ id: `c${i}` })),
    arrows: [],
    conflicts: [],
  }
  return `<!DOCTYPE html><html><head><!-- coderef-canvas:abcdef0123456789 --></head><body>`
    + `\n<script>\nconst DATA = ${JSON.stringify(data)};\nconst boardById = new Map(DATA.boards.map(b => [b.id, b]));\n</script></body></html>`
}

/** 递归目录快照：相对路径 + 大小 + mtime（用于证明只读没碰任何文件）。 */
function snapshot(root) {
  const out = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        out.push(`D ${childRel}`)
        walk(full, childRel)
      } else {
        const info = statSync(full)
        const hash = createHash('sha1').update(readFileSync(full)).digest('hex')
        out.push(`F ${childRel} ${info.size} ${info.mtimeMs} ${hash}`)
      }
    }
  }
  walk(root, '')
  return out
}

/** 直接调用 handler，收集状态码/头/JSON 正文（同 canvas-route.mjs 的 mock 写法）。 */
async function callRoute(handler, method, url = ARTIFACTS_ROUTE_PATH) {
  const headers = {}
  let status = 0
  let text = ''
  const res = {
    set statusCode(value) { status = value },
    get statusCode() { return status },
    setHeader(name, value) { headers[name.toLowerCase()] = value },
    end(body) { text = body ?? '' },
  }
  await handler({ method, url }, res)
  let body = null
  if (text.length > 0) {
    try {
      body = JSON.parse(text)
    } catch (error) {
      throw new Error(`路由正文不是 JSON：${String(error?.message ?? error)}`)
    }
  }
  return { status, headers, body }
}

const byId = (body, id) => body.artifacts.find(item => item.id === id)

console.log('\n# 1. 全部缺失：ok:true + 8 条 missing，不伪造任何东西')

await check('1. 空项目根（什么产物都没有）→ 8 条 missing、counts 自洽、不伪造 path/updatedAt', async () => {
  const root = makeTemp('coderef-artifacts-empty-')
  assert.deepEqual(snapshot(root), [], '空目录应真的是空的')
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const before = Date.now()
  const response = await callRoute(handler, 'GET')
  const after = Date.now()
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(response.headers['cache-control'], 'no-store')
  const body = response.body
  assert.equal(body.ok, true)
  assert.equal(body.project, resolve(root))
  assert.equal(body.rootSource, 'config')
  assert.equal(typeof body.generatedAt, 'number')
  assert.ok(body.generatedAt >= before && body.generatedAt <= after)
  assert.equal('rootReason' in body, true)
  assert.equal(body.artifacts.length, 8)
  assert.deepEqual(body.artifacts.map(item => item.id), [...ARTIFACT_ORDER])
  assert.deepEqual(body.counts, { ready: 0, partial: 0, draft: 0, missing: 8, total: 8 })
  for (const item of body.artifacts) {
    assert.equal(item.status, 'missing', `${item.id} 应为 missing`)
    assert.equal(item.coverage, 'none')
    assert.equal(item.updatedAt, null)
    assert.equal('path' in item, false, `${item.id} 不存在时不得给 path`)
    assert.equal('relativePath' in item, false)
    assert.ok(typeof item.title === 'string' && item.title.length > 0)
    assert.ok(typeof item.summary === 'string' && item.summary.length > 0)
    assert.ok(['deterministic', 'model', 'human', 'injected'].includes(item.source))
    assert.ok(Array.isArray(item.actions) && item.actions.length > 0, `${item.id} 应有可执行动作`)
    for (const action of item.actions) {
      assert.ok(['open', 'ask', 'tab'].includes(action.type))
      if (action.type === 'open') throw new Error(`${item.id} 缺失时不应有 open 动作`)
      if (action.type === 'ask') assert.ok(action.prompt.length > 0)
    }
  }
  assert.equal(byId(body, 'intent').source, 'human')
  assert.equal(byId(body, 'wiki').source, 'model')
  assert.equal(byId(body, 'audit').source, 'deterministic')
  assert.deepEqual(snapshot(root), [], '只读请求后目录必须仍是空的')
})

console.log('\n# 2. 部分/全部存在：状态、updatedAt、items、meta、actions 与真实文件一致')

await check('2. 准备假项目：8 类产物都造真实文件，mtime 可区分新旧', async () => {
  const root = makeTemp('coderef-artifacts-full-')
  // 1) report-plain
  put(root, '.coderef/report/plain/index.html', '<html>人话报告</html>', new Date('2026-12-20T08:00:00Z'))
  put(root, '.coderef/report/plain/index.md', '# 人话报告', new Date('2026-12-20T07:00:00Z'))
  // 2) audit：新文件 2 条（1 high + 1 medium），旧文件 10 条（不应被选中）
  put(root, '.coderef/audit_findings_old.json', JSON.stringify({
    findings: Array.from({ length: 10 }, () => ({ severity: 'low', title: '旧问题' })),
  }), new Date('2026-12-01T00:00:00Z'))
  const newestAudit = put(root, '.coderef/audit_findings_new.json', JSON.stringify({
    findings: [
      { severity: 'high', title: '空指针没判' },
      { severity: 'medium', title: '重复代码' },
    ],
  }), new Date('2026-12-22T09:00:00Z'))
  put(root, '.coderef/scorecard.json', JSON.stringify({ score: 80 }), new Date('2026-12-22T09:05:00Z'))
  put(root, '.coderef/report/html/index.html', '<html>完整审计报告</html>', new Date('2026-12-22T09:10:00Z'))
  // 3) wiki
  put(root, 'docs/wiki/WIKI_INDEX.md', '# Wiki 索引\n- [A](a.md)\n', new Date('2026-12-18T10:00:00Z'))
  put(root, 'docs/wiki/a.md', '# A 模块\n内容\n', new Date('2026-12-18T09:00:00Z'))
  put(root, 'docs/wiki/modules/b.md', '# B 模块\n内容\n', new Date('2026-12-18T08:00:00Z'))
  put(root, 'docs/wiki/.last-update.json', JSON.stringify({ docCount: 3, updatedAt: '2026-12-18T10:00:00Z' }))
  // 4) canvas：旧 html 损坏但真实存在，新 html 可解析
  put(root, '.coderef/canvas/old.html', '<!doctype html><html><body>不是画布</body></html>', new Date('2026-12-05T00:00:00Z'))
  const newestCanvas = put(root, '.coderef/canvas/boards.html', canvasHtml({ title: '订单业务画布' }), new Date('2026-12-21T12:00:00Z'))
  // 5) knowledge
  put(root, '.coderef/arch/identity.json', JSON.stringify([
    { class_name: 'OrderService', verdict: '活跃真身', refs: [] },
    { class_name: 'LegacyOrder', verdict: '遗留残影', refs: [] },
  ]), new Date('2026-12-19T10:00:00Z'))
  put(root, '.coderef/index/coderef_kg_demo.db', 'sqlite-bytes', new Date('2026-12-19T10:01:00Z'))
  const newestArchHtml = put(root, '.coderef/arch_demo.html', '<html>架构</html>', new Date('2026-12-19T10:02:00Z'))
  put(root, '.coderef/arch_canvas_old.html', '<html>旧架构画布</html>', new Date('2026-12-19T10:03:00Z'))
  put(root, '.coderef/project_overview.html', '<html>总览</html>', new Date('2026-12-19T10:04:00Z'))
  // 6) memory
  put(root, '.coderef/dsh/memory-episodes.jsonl', [
    JSON.stringify({ id: 'e1', text: '事实一' }),
    JSON.stringify({ id: 'e2', text: '事实二' }),
    '',
  ].join('\n'), new Date('2026-12-23T08:00:00Z'))
  put(root, '.coderef/dream/DREAM.md', '# 梦\n- [假设] 某假设\n', new Date('2026-12-23T09:00:00Z'))
  put(root, '.coderef/dream/MEMORY.md', '# 记忆\n', new Date('2026-12-23T07:00:00Z'))
  // 7) intent：2 个合法规则
  put(root, 'intent/L0-0001.json', JSON.stringify({ id: 'L0-0001', tier: 'L0', status: 'confirmed', title: '不提供 MCP 出口' }), new Date('2026-11-30T00:00:00Z'))
  put(root, 'intent/L1-0002.json', JSON.stringify({ id: 'L1-0002', tier: 'L1', status: 'confirmed', title: '报告落盘在 .coderef' }), new Date('2026-12-02T00:00:00Z'))
  // 8) governance
  put(root, '.coderef/governance.db', 'sqlite', new Date('2026-12-24T06:00:00Z'))
  const newestBoard = put(root, '.coderef/gov_board.html', '<html>治理看板</html>', new Date('2026-12-24T06:01:00Z'))
  put(root, '.coderef/retrofit/journal.json', JSON.stringify({ steps: [{ id: 's1' }, { id: 's2' }] }), new Date('2026-12-24T06:02:00Z'))
  put(root, '.coderef/gov/work-items/wi-1.json', '{}')
  put(root, '.coderef/gov/work-items/wi-2.json', '{}')
  put(root, '.coderef/gov/work-items/wi-3.json', '{}')

  // 用导出的 collectArtifacts 直接核对（route 之下同一实现）
  const direct = collectArtifacts({ projectRoot: root })
  assert.equal(direct.ok, true)
  assert.equal(direct.artifacts.length, 8)

  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const response = await callRoute(handler, 'GET')
  assert.equal(response.status, 200)
  const body = response.body
  assert.equal(body.ok, true)
  assert.equal(body.rootSource, 'config')
  assert.deepEqual(body.artifacts.map(item => item.id), [...ARTIFACT_ORDER])

  // ---- counts 必须与 artifacts 自洽 ----
  const tally = { ready: 0, partial: 0, draft: 0, missing: 0 }
  for (const item of body.artifacts) tally[item.status] += 1
  assert.deepEqual(body.counts, { ...tally, total: 8 })
  assert.deepEqual(body.counts, { ready: 8, partial: 0, draft: 0, missing: 0, total: 8 })

  // ---- 1) report-plain ----
  const plain = byId(body, 'report-plain')
  assert.equal(plain.status, 'ready')
  assert.equal(plain.coverage, 'full')
  assert.equal(plain.source, 'deterministic')
  assert.equal(plain.updatedAt, new Date('2026-12-20T08:00:00Z').getTime())
  assert.equal(plain.path, join(root, '.coderef', 'report', 'plain', 'index.html'))
  assert.equal(plain.relativePath, '.coderef/report/plain/index.html')
  assert.ok(existsSync(plain.path))
  assert.ok(plain.meta.some(m => m.label === '更新时间'))
  assert.ok(plain.actions.some(a => a.type === 'open' && a.path === plain.path))
  assert.ok(
    plain.actions.some(a => a.type === 'open' && a.label === '打开评估台'
      && a.path === join(root, '.coderef', 'report', 'html', 'index.html')),
    '评估台文件存在时，人话报告卡应给「打开评估台」入口（指向 .coderef/report/html/index.html）',
  )
  assert.ok(plain.actions.some(a => a.type === 'ask' && /coderef_report/.test(a.prompt)))
  assert.ok(plain.actions.some(a => a.label.includes('刷新')))

  // ---- 2) audit ----
  const audit = byId(body, 'audit')
  assert.equal(audit.status, 'ready')
  assert.equal(audit.coverage, 'full')
  assert.equal(audit.path, newestAudit)
  assert.equal(audit.updatedAt, new Date('2026-12-22T09:00:00Z').getTime())
  const auditMeta = Object.fromEntries(audit.meta.map(m => [m.label, m.value]))
  assert.equal(auditMeta['发现总数'], '2', '应取最新那份 audit_findings_new.json，而不是旧的 10 条')
  assert.equal(auditMeta['高危'], '1')
  assert.equal(auditMeta['中危'], '1')
  assert.equal(auditMeta['低危'], '0')
  assert.equal(auditMeta['提示'], '0')
  assert.match(auditMeta['记分卡'], /scorecard\.json/)
  assert.match(audit.summary, /共 2 条发现/)
  assert.ok(audit.actions.some(a => a.type === 'open' && a.path === join(root, '.coderef', 'report', 'html', 'index.html')))
  assert.ok(audit.actions.some(a => a.type === 'ask' && /coderef_audit/.test(a.prompt)))

  // ---- 3) wiki ----
  const wiki = byId(body, 'wiki')
  assert.equal(wiki.status, 'ready')
  assert.equal(wiki.coverage, 'full')
  assert.equal(wiki.source, 'model')
  const wikiMeta = Object.fromEntries(wiki.meta.map(m => [m.label, m.value]))
  assert.equal(wikiMeta['文档数'], '3')
  assert.match(wikiMeta['索引文件'], /WIKI_INDEX\.md/)
  assert.equal(wiki.updatedAt, new Date('2026-12-18T10:00:00Z').getTime())
  assert.equal(wiki.path, join(root, 'docs', 'wiki', 'WIKI_INDEX.md'))
  assert.equal(wiki.relativePath, 'docs/wiki/WIKI_INDEX.md')
  assert.equal(wiki.items.length, 3)
  assert.deepEqual(wiki.items.map(item => item.label).sort(), ['WIKI_INDEX.md', 'a.md', 'modules/b.md'])
  for (const item of wiki.items) {
    assert.ok(item.path && existsSync(item.path), `wiki item ${item.label} 的 path 必须是真实存在的绝对路径`)
  }
  assert.ok(wiki.actions.some(a => a.type === 'open' && a.path === join(root, 'docs', 'wiki', 'WIKI_INDEX.md')))
  assert.ok(wiki.actions.some(a => a.type === 'ask' && /coderef_docs/.test(a.prompt)))

  // ---- 4) canvas ----
  const canvas = byId(body, 'canvas')
  assert.equal(canvas.status, 'ready')
  assert.equal(canvas.coverage, 'full')
  assert.equal(canvas.path, newestCanvas)
  assert.equal(canvas.relativePath, '.coderef/canvas/boards.html')
  assert.equal(canvas.updatedAt, new Date('2026-12-21T12:00:00Z').getTime())
  assert.equal(canvas.items.length, 2)
  assert.equal(canvas.items[0].label, 'boards.html')
  assert.equal(canvas.items[0].path, newestCanvas)
  assert.equal(canvas.items[0].status, 'ready')
  assert.equal(canvas.items[1].label, 'old.html')
  assert.equal(canvas.items[1].status, 'partial', '损坏画布仍列出但标 partial')
  const canvasMeta = Object.fromEntries(canvas.meta.map(m => [m.label, m.value]))
  assert.equal(canvasMeta['画布份数'], '2')
  assert.ok(canvas.actions.some(a => a.type === 'tab' && a.target === 'canvas'))
  assert.ok(canvas.actions.some(a => a.type === 'open' && a.path === newestCanvas))

  // ---- 5) knowledge ----
  const knowledge = byId(body, 'knowledge')
  assert.equal(knowledge.status, 'ready')
  assert.equal(knowledge.coverage, 'full')
  const knowledgeMeta = Object.fromEntries(knowledge.meta.map(m => [m.label, m.value]))
  assert.equal(knowledgeMeta['架构身份条目'], '2')
  assert.match(knowledgeMeta['身份结论'], /活跃真身 1/)
  assert.match(knowledgeMeta['身份结论'], /遗留残影 1/)
  assert.match(knowledgeMeta['知识图谱库'], /coderef_kg_demo\.db/)
  assert.match(knowledgeMeta['架构页面'], /arch_demo\.html/)
  assert.match(knowledgeMeta['架构画布'], /arch_canvas_old\.html/)
  assert.match(knowledgeMeta['项目总览'], /project_overview\.html/)
  assert.equal(knowledge.path, join(root, '.coderef', 'project_overview.html'), '最新 html 是 project_overview.html')
  assert.equal(knowledge.updatedAt, new Date('2026-12-19T10:04:00Z').getTime())
  assert.ok(knowledge.actions.some(a => a.type === 'open' && a.path === join(root, '.coderef', 'project_overview.html')))
  assert.ok(
    knowledge.actions.some(a => a.type === 'ask'
      && /coderef_audit/.test(a.prompt) && /coderef_arch_identity/.test(a.prompt)),
    '重建提示只应点名当前暴露的工具（coderef_audit / coderef_arch_identity）',
  )
  assert.ok(
    body.artifacts.every(item => (item.actions ?? [])
      .every(a => !/coderef_architecture\b/.test(a.prompt ?? ''))),
    '成果页任何提示都不应点名未暴露的 coderef_architecture',
  )
  assert.ok(newestArchHtml && existsSync(newestArchHtml))
  assert.ok(knowledge.items.every(item => item.path && existsSync(item.path)))

  // ---- 6) memory ----
  const memory = byId(body, 'memory')
  assert.equal(memory.status, 'ready')
  assert.equal(memory.coverage, 'full')
  const memoryMeta = Object.fromEntries(memory.meta.map(m => [m.label, m.value]))
  assert.equal(memoryMeta['操作记忆条数'], '2')
  assert.match(memoryMeta['梦笔记 DREAM.md'], /UTC/)
  assert.match(memoryMeta['记忆笔记 MEMORY.md'], /UTC/)
  assert.deepEqual(memory.items.map(item => item.label).sort(), ['memory-episodes.jsonl', 'MEMORY.md', 'DREAM.md'].map(s => s === 'memory-episodes.jsonl' ? '操作记忆（memory-episodes.jsonl）' : s === 'MEMORY.md' ? '记忆笔记 MEMORY.md' : '梦笔记 DREAM.md').sort())
  for (const item of memory.items) assert.ok(item.path && existsSync(item.path))
  assert.equal(memory.path, join(root, '.coderef', 'dream', 'DREAM.md'))
  assert.ok(memory.actions.some(a => a.type === 'open' && a.path === join(root, '.coderef', 'dream', 'DREAM.md')))
  assert.ok(memory.actions.some(a => a.type === 'ask' && /coderef_operation_memory/.test(a.prompt)))
  assert.equal(memory.updatedAt, new Date('2026-12-23T09:00:00Z').getTime())

  // ---- 7) intent ----
  const intent = byId(body, 'intent')
  assert.equal(intent.status, 'ready')
  assert.equal(intent.source, 'human')
  assert.equal(intent.coverage, 'full')
  const intentMeta = Object.fromEntries(intent.meta.map(m => [m.label, m.value]))
  assert.equal(intentMeta['规则数'], '2')
  assert.equal(intent.items.length, 2)
  assert.equal(intent.items[0].label, '不提供 MCP 出口')
  assert.equal(intent.items[0].value, 'L0-0001 · L0 · confirmed')
  assert.equal(intent.items[0].path, join(root, 'intent', 'L0-0001.json'))
  assert.ok(intent.items.every(item => item.path && existsSync(item.path)))
  assert.equal(intent.updatedAt, new Date('2026-12-02T00:00:00Z').getTime())

  // ---- 8) governance ----
  const gov = byId(body, 'governance')
  assert.equal(gov.status, 'ready')
  const govMeta = Object.fromEntries(gov.meta.map(m => [m.label, m.value]))
  assert.equal(govMeta['工作项数'], '3')
  assert.match(govMeta['治理台账'], /governance\.db/)
  assert.match(govMeta['治理看板'], /gov_board\.html/)
  assert.match(govMeta['改造链条'], /2 项/)
  assert.equal(gov.path, newestBoard)
  assert.equal(gov.updatedAt, new Date('2026-12-24T06:02:00Z').getTime())
  assert.ok(gov.actions.some(a => a.type === 'open' && a.path === newestBoard))
  assert.ok(gov.actions.some(a => a.type === 'ask' && /coderef_gov_issues/.test(a.prompt)))
})

console.log('\n# 3. 损坏/异常文件：partial 且如实说明，不编数字')

await check('3. audit 发现文件是坏 JSON → partial，写明解析失败，不给任何统计数字', async () => {
  const root = makeTemp('coderef-artifacts-bad-audit-')
  const mtime = new Date('2026-12-10T00:00:00Z')
  const file = put(root, '.coderef/audit_findings_broken.json', '{ this is not json ', mtime)
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const { status, body } = await callRoute(handler, 'GET')
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  const audit = byId(body, 'audit')
  assert.equal(audit.status, 'partial')
  assert.equal(audit.coverage, 'partial')
  assert.equal(audit.updatedAt, mtime.getTime())
  assert.equal(audit.path, file)
  assert.match(audit.summary, /解析失败/)
  assert.match(audit.summary, /读不出/)
  const labels = audit.meta.map(m => m.label)
  assert.equal(labels.includes('高危'), false, '解析失败不得给出任何统计数字')
  assert.equal(labels.includes('发现总数'), false)
  assert.ok(audit.meta.some(m => m.label === '解析' && /失败/.test(m.value)))
  assert.deepEqual(body.counts, { ready: 0, partial: 1, draft: 0, missing: 7, total: 8 })
})

await check('3b. audit JSON 合法但没有 findings 列表 → partial，说明结构不对', async () => {
  const root = makeTemp('coderef-artifacts-shape-audit-')
  put(root, '.coderef/audit_findings_x.json', JSON.stringify({ summary: { ok: true } }))
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const audit = byId((await callRoute(handler, 'GET')).body, 'audit')
  assert.equal(audit.status, 'partial')
  assert.equal(audit.coverage, 'partial')
  assert.match(audit.summary, /找不到 findings 列表/)
  assert.equal(audit.meta.some(m => m.label === '高危'), false)
})

await check('3c. audit 兼容数组形状的 findings（顶层数组），可正常统计', async () => {
  const root = makeTemp('coderef-artifacts-array-audit-')
  put(root, '.coderef/audit_findings_arr.json', JSON.stringify([
    { severity: 'critical', title: '严重' },
    { severity: 'info', title: '提示' },
  ]))
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const audit = byId((await callRoute(handler, 'GET')).body, 'audit')
  assert.equal(audit.status, 'ready')
  const meta = Object.fromEntries(audit.meta.map(m => [m.label, m.value]))
  assert.equal(meta['发现总数'], '2')
  assert.equal(meta['高危'], '1')
  assert.equal(meta['提示'], '1')
})

await check('3d. memory 记录全坏 → partial；intent 混合好坏 → partial/partial，好条 target ready、坏条目标 partial 且写明读不出', async () => {
  const root = makeTemp('coderef-artifacts-bad-mem-')
  put(root, '.coderef/dsh/memory-episodes.jsonl', 'not-json-line-1\nnot-json-line-2\n')
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const first = await callRoute(handler, 'GET')
  const memory = byId(first.body, 'memory')
  assert.equal(memory.status, 'partial')
  assert.equal(memory.coverage, 'partial')
  assert.match(memory.summary, /操作记忆文件存在，但 2 行都解析不出 JSON 记录/)
  assert.ok(memory.meta.some(m => m.label === '操作记忆' && /解析不出 JSON/.test(m.value)))
  assert.equal(memory.meta.some(m => m.label === '操作记忆条数'), false, '解析失败不得编造条数')

  put(root, 'intent/L0-ok.json', JSON.stringify({ id: 'L0-ok', title: '合法规则' }))
  put(root, 'intent/L0-bad.json', '{oops')
  const second =   await callRoute(handler, 'GET')
  const intent = byId(second.body, 'intent')
  assert.equal(intent.status, 'partial', '有规则 JSON 读不出时整项不能称 ready')
  assert.equal(intent.coverage, 'partial')
  const okItem = intent.items.find(item => item.label === '合法规则')
  const badItem = intent.items.find(item => item.label === 'L0-bad.json')
  assert.ok(okItem && okItem.status === 'ready')
  assert.ok(badItem && badItem.status === 'partial')
  assert.match(badItem.value, /JSON 解析失败/)
  assert.ok(intent.meta.some(m => m.label === '读不出的规则' && /1 条/.test(m.value)))
  assert.equal(byId(second.body, 'intent').summary.includes('1 条 JSON 读不出'), true)
})

console.log('\n# 4. 按会话根解析 / 退回配置根')

await check('4. ?session= 命中会话 cwd → rootSource=session 且读的是会话工作区；解析不到退回配置根并带 rootReason', async () => {
  const configRoot = makeTemp('coderef-artifacts-config-root-')
  const sessionRootDir = makeTemp('coderef-artifacts-session-root-')
  // 配置根与会话根放不同产物：用于证明到底读了哪个根
  put(sessionRootDir, '.coderef/report/plain/index.html', '<html>会话项目的人话报告</html>', new Date('2026-12-25T00:00:00Z'))
  put(sessionRootDir, 'intent/S-1.json', JSON.stringify({ id: 'S-1', title: '会话项目规则' }))
  put(configRoot, '.coderef/report/plain/index.html', '<html>配置根的人话报告</html>', new Date('2026-12-01T00:00:00Z'))

  const ctx = {
    sessions: {
      get(id) {
        if (id === 'live') return { header: { cwd: sessionRootDir } }
        if (id === 'no-cwd') return { header: {} }
        if (id === 'gone') return { header: { cwd: join(sessionRootDir, 'removed-dir') } }
        return undefined
      },
    },
  }
  const sessionRoot = createSessionRootResolver({ ctx, projectRoot: configRoot })
  const handler = createArtifactsRouteHandler({ projectRoot: configRoot, sessionRoot })

  const live = await callRoute(handler, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=live`)
  assert.equal(live.status, 200)
  assert.equal(live.body.ok, true)
  assert.equal(live.body.rootSource, 'session')
  assert.equal(live.body.project, resolve(sessionRootDir))
  assert.equal('rootReason' in live.body, false, '命中会话根时不应带 rootReason')
  assert.equal(byId(live.body, 'report-plain').path, join(sessionRootDir, '.coderef', 'report', 'plain', 'index.html'))
  assert.equal(byId(live.body, 'intent').items[0].label, '会话项目规则')
  assert.equal(byId(live.body, 'canvas').status, 'missing', '会话根没有画布')
  assert.equal(live.body.counts.total, 8)

  const gone = await callRoute(handler, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=gone`)
  assert.equal(gone.status, 200)
  assert.equal(gone.body.ok, true)
  assert.equal(gone.body.rootSource, 'config')
  assert.equal(gone.body.project, resolve(configRoot))
  assert.match(gone.body.rootReason, /不存在/)
  assert.equal(byId(gone.body, 'report-plain').path, join(configRoot, '.coderef', 'report', 'plain', 'index.html'))

  const noCwd = await callRoute(handler, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=no-cwd`)
  assert.equal(noCwd.body.rootSource, 'config')
  assert.match(noCwd.body.rootReason, /没有记录工作目录/)

  const unknown = await callRoute(handler, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=not-live`)
  assert.equal(unknown.body.rootSource, 'config')
  assert.match(unknown.body.rootReason, /不在当前宿主/)

  const noSession = await callRoute(handler, 'GET')
  assert.equal(noSession.body.rootSource, 'config')
  assert.match(noSession.body.rootReason, /没有带会话 id/)

  // 可注入的 sessionRoot mock 也按同一契约工作
  const injected = createArtifactsRouteHandler({
    projectRoot: configRoot,
    sessionRoot: id => (id === 'mock' ? { root: sessionRootDir, source: 'session' } : { root: configRoot, source: 'config', reason: '模拟回退' }),
  })
  const mocked = await callRoute(injected, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=mock`)
  assert.equal(mocked.body.rootSource, 'session')
  assert.equal(mocked.body.project, resolve(sessionRootDir))
})

await check('4b. 显式 intentDir 覆盖只影响意图目录；未传时用 <解析到的根>/intent', async () => {
  const root = makeTemp('coderef-artifacts-intent-root-')
  const customIntent = makeTemp('coderef-artifacts-intent-custom-')
  put(customIntent, 'C-1.json', JSON.stringify({ id: 'C-1', title: '自定义目录规则' }))
  const handler = createArtifactsRouteHandler({ projectRoot: root, intentDir: customIntent })
  const response = await callRoute(handler, 'GET')
  const intent = byId(response.body, 'intent')
  assert.equal(intent.status, 'ready')
  assert.equal(intent.items[0].label, '自定义目录规则')
  assert.equal(intent.items[0].path, join(customIntent, 'C-1.json'))
  assert.equal(intent.meta.some(m => m.label === '意图目录' && m.value === resolve(customIntent)), true)
  // 默认不传 intentDir：退回 <root>/intent
  const plain = createArtifactsRouteHandler({ projectRoot: root })
  assert.equal(byId((await callRoute(plain, 'GET')).body, 'intent').status, 'missing')
})

console.log('\n# 5. 只读与错误约定（同 canvas 路由）')

await check('5. 非 GET/HEAD → 405 + Allow: GET, HEAD + ok:false/artifacts:[]；HEAD 与 GET 同形', async () => {
  const root = makeTemp('coderef-artifacts-method-')
  put(root, '.coderef/report/plain/index.html', '<html>x</html>')
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const response = await callRoute(handler, method)
    assert.equal(response.status, 405, `${method} 应 405`)
    assert.equal(response.headers.allow, 'GET, HEAD')
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, /只支持 GET/)
    assert.deepEqual(response.body.artifacts, [])
  }
  const head = await callRoute(handler, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(head.headers['cache-control'], 'no-store')
  assert.equal(head.body.ok, true)
  assert.equal(head.body.artifacts.length, 8)
  // 写方法连收集器都不该触发
  let collected = 0
  const spy = createArtifactsRouteHandler({ projectRoot: root, collect: () => { collected += 1; throw new Error('不该被调用') } })
  const rejected = await callRoute(spy, 'POST')
  assert.equal(rejected.status, 405)
  assert.equal(collected, 0, '写方法必须在读盘之前就被拒绝')
})

await check('5b. 根缺失 / 根不存在 / 根是文件 / collect 抛错 / collect ok:false → 500 { ok:false, error, artifacts:[] }', async () => {
  const missing = createArtifactsRouteHandler({ projectRoot: '   ' })
  const r1 = await callRoute(missing, 'GET')
  assert.equal(r1.status, 500)
  assert.equal(r1.body.ok, false)
  assert.match(r1.body.error, /项目根缺失/)
  assert.deepEqual(r1.body.artifacts, [])

  const notExist = createArtifactsRouteHandler({ projectRoot: join(makeTemp('coderef-artifacts-noexist-'), 'nope') })
  const r2 = await callRoute(notExist, 'GET')
  assert.equal(r2.status, 500)
  assert.equal(r2.body.ok, false)
  assert.match(r2.body.error, /项目根不可访问|项目根不存在/)
  assert.deepEqual(r2.body.artifacts, [])

  const fileRoot = makeTemp('coderef-artifacts-fileroot-')
  const filePath = put(fileRoot, 'a.txt', 'x')
  const r3 = await callRoute(createArtifactsRouteHandler({ projectRoot: filePath }), 'GET')
  assert.equal(r3.status, 500)
  assert.equal(r3.body.ok, false)
  assert.match(r3.body.error, /不是目录/)
  assert.deepEqual(r3.body.artifacts, [])

  const throwing = createArtifactsRouteHandler({
    projectRoot: fileRoot,
    collect: () => { throw new Error('EACCES: 读盘炸了') },
  })
  const r4 = await callRoute(throwing, 'GET')
  assert.equal(r4.status, 500)
  assert.equal(r4.body.ok, false)
  assert.match(r4.body.error, /成果清单读取异常/)
  assert.match(r4.body.error, /EACCES/)
  assert.deepEqual(r4.body.artifacts, [])

  const failing = createArtifactsRouteHandler({
    projectRoot: fileRoot,
    collect: () => ({ ok: false, error: '模拟收集失败', artifacts: [] }),
  })
  const r5 = await callRoute(failing, 'GET')
  assert.equal(r5.status, 500)
  assert.equal(r5.body.ok, false)
  assert.equal(r5.body.error, '模拟收集失败')
  assert.deepEqual(r5.body.artifacts, [])
})

await check('5c. 只读：一整轮 GET/HEAD/写方法请求前后，项目目录快照逐字节一致', async () => {
  const root = makeTemp('coderef-artifacts-readonly-')
  put(root, '.coderef/report/plain/index.html', '<html>x</html>')
  put(root, '.coderef/audit_findings_a.json', JSON.stringify({ findings: [{ severity: 'high' }] }))
  put(root, 'docs/wiki/WIKI_INDEX.md', '# idx')
  put(root, 'docs/wiki/a.md', '# a')
  put(root, '.coderef/canvas/boards.html', canvasHtml())
  put(root, '.coderef/arch/identity.json', JSON.stringify([{ class_name: 'A', verdict: '活跃真身' }]))
  put(root, '.coderef/dsh/memory-episodes.jsonl', `${JSON.stringify({ id: 'e1' })}\n`)
  put(root, 'intent/L0-0001.json', JSON.stringify({ id: 'L0-0001', title: 't' }))
  put(root, '.coderef/governance.db', 'sqlite')
  const before = snapshot(root)
  const handler = createArtifactsRouteHandler({ projectRoot: root })
  const get = await callRoute(handler, 'GET')
  assert.equal(get.status, 200)
  assert.equal(get.body.ok, true)
  await callRoute(handler, 'HEAD')
  await callRoute(handler, 'POST')
  await callRoute(handler, 'DELETE')
  await callRoute(handler, 'GET', `${ARTIFACTS_ROUTE_PATH}?session=x`)
  const after = snapshot(root)
  assert.deepEqual(after, before, '只读路由不得创建/修改/删除任何文件')
})

console.log('\n# 6. 注册与导出')

await check('6. 注册：没有 webServer 如实不注册；有 webServer 注册 exact + auth:required 路由并可 dispose', () => {
  const root = makeTemp('coderef-artifacts-register-')
  const none = registerArtifactsRoute({ ctx: {}, projectRoot: root })
  assert.equal(none.registered, false)
  assert.match(none.reason, /webServer/)

  const routes = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) }
      },
    },
  }
  const result = registerArtifactsRoute({ ctx, projectRoot: root })
  assert.equal(result.registered, true)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(routes[0].path, ARTIFACTS_ROUTE_PATH)
  assert.equal(routes[0].path, '/plugin/coderef/artifacts')
  assert.equal(routes[0].auth, 'required')
  assert.equal(typeof routes[0].handler, 'function')
  result.dispose()
  assert.equal(routes.length, 0)

  const broken = registerArtifactsRoute({
    ctx: { webServer: { register() { throw new Error('端口被占用') } } },
    projectRoot: root,
  })
  assert.equal(broken.registered, false)
  assert.match(broken.reason, /端口被占用/)
})

console.log(`\n${passed} checks passed`)
