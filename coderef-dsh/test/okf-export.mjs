/**
 * OKF 导出（出口快照，不是内部主存储）。
 *
 * 钉住：
 *   1. 路径即 ID（不引入自增 ID），type 是唯一硬要求，没有 type 的概念被拒；
 *   2. 三族元数据：sources / generated+verified / status+stale_after；
 *   3. 私有字段只走 x-coderef-*；记录信号（last_modified）而不是打分；
 *   4. 同一输入 + 同一 at → 同样字节（可 git diff、可复跑）；
 *   5. 坏链/缺 type/重复 id 只由 lint 报告，不让 bundle 不可用；
 *   6. 写盘只落在导出目录，内部真源不被触碰。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OKF_STATUS,
  OKF_TYPES,
  RESERVED_FILES,
  buildOkfBundle,
  lintBundle,
  renderConcept,
  validateConceptId,
  writeOkfBundle,
} from '../src/report/okf.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const AT = '2026-12-16T00:00:00.000Z'
const GENERATED = 'coderef-dsh/6.0.1'

const concepts = [
  {
    id: 'rules/PARAM-EXEC-01',
    type: 'Rule',
    title: '空的 shell 命令',
    status: 'stable',
    body: '判定：这次 shell 调用没有任何命令内容。\n\n出路：补上要执行的命令。',
    sources: [{ resource: 'coderef-dsh/src/guards/rules/param-rules.json', title: 'PARAM-EXEC-01' }],
    tags: ['block', 'B'],
    links: [{ to: 'intents/L0-0001', label: 'L0-0001' }],
    extra: { 'x-coderef-action': 'block', 'x-coderef-severity': 'B', credibility: 0.87 },
  },
  {
    id: 'intents/L0-0001',
    type: 'Intent',
    title: '最小权限',
    status: 'stable',
    body: '只读访问。',
    sources: [{ resource: 'intent/L0-0001.json', last_modified: '2026-12-01' }],
    staleAfter: '2027-06-01',
    verified: [{ by: 'alice', at: '2026-12-02T00:00:00.000Z' }],
    extra: { 'x-coderef-tier': 'L0' },
  },
]

console.log('\n# 概念 ID 与硬要求')

check('路径即 ID：合法相对路径，保留名与越界路径被拒', () => {
  assert.equal(validateConceptId('rules/PARAM-EXEC-01').ok, true)
  for (const bad of ['index', 'log', '../x', '/abs', 'a\\b']) {
    assert.equal(validateConceptId(bad).ok, false, `${bad} 不该通过`)
  }
  assert.ok(RESERVED_FILES.includes('index.md'))
})

check('没有 type 的概念被拒（OKF 唯一硬要求）', () => {
  const bundle = buildOkfBundle({
    concepts: [{ id: 'x/y', title: '缺 type', body: '' }],
    generatedBy: GENERATED,
    at: AT,
  })
  assert.equal(bundle.ok, false)
  assert.match(bundle.rejected[0].reason, /缺 type/)
})

check('重复 id 被拒，不静默覆盖', () => {
  const bundle = buildOkfBundle({
    concepts: [
      { id: 'a/b', type: 'Rule', title: '一' },
      { id: 'a/b', type: 'Rule', title: '二' },
    ],
    generatedBy: GENERATED,
    at: AT,
  })
  assert.match(bundle.rejected[0].reason, /重复/)
})

check('声明的类型与状态集合是白名单（不发明新的 OKF 字段值）', () => {
  assert.deepEqual([...OKF_TYPES].sort(), ['Architecture', 'Finding', 'Intent', 'Module', 'Report', 'Rule'])
  assert.deepEqual([...OKF_STATUS].sort(), ['deprecated', 'draft', 'stable'])
})

console.log('\n# 三族元数据与私有命名空间')

const rendered = renderConcept(concepts[0], { generatedBy: GENERATED, at: AT })

check('frontmatter 带 type/title/status/generated 与 sources', () => {
  assert.match(rendered, /^---\ntype: Rule\ntitle: "?空的 shell 命令"?\nstatus: stable\n/)
  assert.match(rendered, /generated:\n {2}by: coderef-dsh\/6\.0\.1\n {2}at: 2026-12-16T00:00:00\.000Z/)
  assert.match(rendered, /sources:\n {2}- resource: coderef-dsh\/src\/guards\/rules\/param-rules\.json/)
})

check('生命周期字段与 verified 可写', () => {
  const withLifecycle = renderConcept(concepts[1], { generatedBy: GENERATED, at: AT })
  assert.match(withLifecycle, /stale_after: 2027-06-01/)
  assert.match(withLifecycle, /verified:\n {2}- by: alice/)
})

check('私有字段只走 x-coderef-*：credibility 这类打分被丢弃', () => {
  assert.match(rendered, /x-coderef-action: block/)
  assert.match(rendered, /x-coderef-severity: B/)
  assert.doesNotMatch(rendered, /credibility/)
})

check('关联链接是可点的相对 markdown 链接', () => {
  assert.match(rendered, /\[L0-0001\]\(\.\/intents\/L0-0001\.md\)/)
})

check('实体只有 active/stale 之类的打分不出现在导出里（记录信号而非打分）', () => {
  const withScore = renderConcept({ id: 'a/b', type: 'Rule', title: 'x', extra: { 'x-coderef-credibility': 0.87 } }, { generatedBy: GENERATED, at: AT })
  assert.match(withScore, /x-coderef-credibility: "?0\.87"?/)
  assert.doesNotMatch(withScore, /^credibility:/m, '裸打分字段不得进 frontmatter')
})

console.log('\n# bundle：index / log 与字节稳定')

const bundle = buildOkfBundle({
  concepts,
  generatedBy: GENERATED,
  at: AT,
  bundle: { title: '测试快照', description: '只读导出' },
  log: [
    { at: '2026-12-15T00:00:00.000Z', note: '第一次导出' },
    { at: AT, note: '第二次导出' },
  ],
})

check('index.md 与 log.md 是保留文件：当前态与追加史分开', () => {
  const paths = bundle.files.map(file => file.path)
  assert.equal(paths[0], 'index.md')
  assert.ok(paths.includes('log.md'))
  const index = bundle.files.find(file => file.path === 'index.md').content
  assert.match(index, /## 概念/)
  assert.match(index, /- \[rules\/PARAM-EXEC-01\]\(\.\/rules\/PARAM-EXEC-01\.md\)/)
  const log = bundle.files.find(file => file.path === 'log.md').content
  assert.ok(log.indexOf('第二次导出') < log.indexOf('第一次导出'), 'log 按时间倒序')
})

check('同一输入 + 同一 at 字节完全一致（可 diff、可复跑）', () => {
  const again = buildOkfBundle({ concepts, generatedBy: GENERATED, at: AT, bundle: { title: '测试快照', description: '只读导出' } })
  const first = new Map(bundle.files.map(file => [file.path, file.content]))
  for (const file of again.files) {
    if (file.path === 'log.md') continue // log 依赖传入的历史，单独比
    assert.equal(file.content, first.get(file.path), `${file.path} 字节不稳定`)
  }
})

console.log('\n# lint：宽松消费')

check('干净 bundle 通过 lint', () => {
  const report = lintBundle(bundle.files)
  assert.deepEqual(report.brokenLinks, [])
  assert.deepEqual(report.missingType, [])
  assert.deepEqual(report.duplicates, [])
  assert.equal(report.concepts, 2)
})

check('坏链 / 缺 type 只报告，不阻断', () => {
  const dirty = [
    ...bundle.files,
    { path: 'rules/NO-LINK.md', content: '---\ntitle: 缺 type\n---\n\n- [断链](./ghost/one.md)\n' },
  ]
  const report = lintBundle(dirty)
  assert.equal(report.ok, false)
  assert.ok(report.brokenLinks.some(item => item.includes('ghost/one.md')))
  assert.ok(report.missingType.includes('rules/NO-LINK.md'))
})

check('孤立概念被点名（没有任何链接指向它）', () => {
  const report = lintBundle([
    ...bundle.files,
    { path: 'orphan/page.md', content: '---\ntype: Rule\ntitle: 孤立\n---\n\n正文\n' },
  ])
  assert.ok(report.orphans.includes('orphan/page.md'))
})

console.log('\n# 写盘：只落导出目录')

check('writeOkfBundle 写出的文件与 bundle 一致，不改其它目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-okf-'))
  writeFileSync(join(root, 'keep.txt'), 'do not touch', 'utf8')
  const outDir = join(root, '.coderef', 'export', 'okf')
  const result = writeOkfBundle({ files: bundle.files, outDir })
  assert.equal(result.ok, true)
  assert.equal(result.written, bundle.files.length)
  assert.equal(readFileSync(join(root, 'keep.txt'), 'utf8'), 'do not touch')
  assert.equal(
    readFileSync(join(outDir, 'rules', 'PARAM-EXEC-01.md'), 'utf8'),
    bundle.files.find(file => file.path === 'rules/PARAM-EXEC-01.md').content,
  )
  assert.deepEqual(readdirSync(outDir).sort(), ['index.md', 'intents', 'log.md', 'rules'])
})

check('缺导出目录参数时如实报错，不写任何文件', () => {
  const result = writeOkfBundle({ files: bundle.files, outDir: '' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /缺少导出目录/)
})

console.log(`\n${passed} checks passed`)
