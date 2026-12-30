/**
 * 「成果清单」边界/诚实口径测试（第二轮 review 修复回归）。
 *
 * 覆盖：
 *   A. intent 软链/junction 指向项目外 → 拒绝读取，不泄露外部标题/路径；指向项目内仍可用；
 *      Windows 上用目录 junction 覆盖「intent 下 *.json 条目真实路径越界」（A3/A3b），
 *      文件软链仅在支持的环境额外验证（A3c，失败按声明式 SKIP 并说明已被 junction 覆盖）；
 *   B. 状态口径统一为诚实 partial：report 占名目录、knowledge identity 坏 JSON/目录占名、
 *      memory 混合坏行/占名目录、intent 全坏 JSON、wiki 路径非目录/深度截断/坏 last-update、
 *      audit 超大文件（截断不谎称损坏，解析出部分也不冒充满分）、
 *      audit 超过 50 份匹配文件仍选到真正最新的一份、canvas 同样；
 *   C. 全缺仍 8 missing 不回归（由 artifacts-route.mjs 覆盖，这里再确认一次空根）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_READ_BYTES, MAX_SCAN_FILES, collectArtifacts } from '../src/artifacts/collect.js'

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

function put(root, rel, content, mtime = null) {
  const file = join(root, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  if (mtime !== null) utimesSync(file, mtime, mtime)
  return file
}

/** 尝试创建目录软链/junction；失败返回 ''（测试跳过并说明）。 */
function tryLinkDir(target, link) {
  for (const type of ['junction', 'dir']) {
    try {
      symlinkSync(target, link, type)
      return type
    } catch { /* 换下一种 */ }
  }
  return ''
}
function tryLinkFile(target, link) {
  try {
    symlinkSync(target, link, 'file')
    return 'file'
  } catch {
    // 缺权限/平台不支持（如 Windows 未开开发者模式）：调用方按声明式 SKIP 处理，
    // 同一「*.json 条目真实路径越界」分支已由目录 junction 用例 A3/A3b 实际覆盖。
    console.log('SKIP: 当前环境无法创建文件软链（缺权限/平台限制），条目真实路径越界由目录 junction 用例覆盖')
    return ''
  }
}

const collect = root => collectArtifacts({ projectRoot: root })
const byId = (result, id) => result.artifacts.find(item => item.id === id)
const metaMap = item => Object.fromEntries((item.meta ?? []).map(m => [m.label, m.value]))

function canvasHtml(title = '业务画布') {
  const data = { version: 1, mode: 'declared', title, boards: [{ id: 'b0' }], cards: [{ id: 'c0' }], arrows: [], conflicts: [] }
  return `<!DOCTYPE html><html><head><!-- coderef-canvas:abcdef0123456789 --></head><body>`
    + `\n<script>\nconst DATA = ${JSON.stringify(data)};\nconst boardById = new Map(DATA.boards.map(b => [b.id, b]));\n</script></body></html>`
}

console.log('\n# A. intent 越界软链/ junction')

await check('A1. intent 是指向项目外的 junction/软链 → partial 且拒绝读取，不泄露外部标题/路径', async () => {
  const root = makeTemp('coderef-edge-intent-'
  )
  const outside = makeTemp('coderef-edge-outside-')
  put(outside, 'SECRET-RULE.json', JSON.stringify({ id: 'EXT-SECRET-ID', title: '外部机密标题', tier: 'L0' }))
  const link = join(root, 'intent')
  const type = tryLinkDir(outside, link)
  if (type === '') {
    console.log('    (skip: 当前环境无权限创建 junction/软链，无法验证越界拦截)')
    return
  }
  const result = collect(root)
  const intent = byId(result, 'intent')
  assert.equal(intent.status, 'partial', '越界应 partial 而不是 ready/missing')
  assert.equal(intent.coverage, 'partial')
  assert.match(intent.summary, /跑出了项目根|拒绝读取/)
  assert.deepEqual(intent.items, [])
  const serialized = JSON.stringify(intent)
  assert.equal(serialized.includes('外部机密标题'), false, '不得泄露外部 JSON 标题')
  assert.equal(serialized.includes('EXT-SECRET-ID'), false, '不得泄露外部 rule id')
  assert.equal(serialized.includes(outside.replace(/\\/g, '\\\\')), false, '不得回传外部目录路径')
  const meta = metaMap(intent)
  assert.match(meta['读取失败'], /跑出了项目根/)
})

await check('A2. intent 软链指向项目内目录 → 仍允许读取', async () => {
  const root = makeTemp('coderef-edge-intent-in-')
  put(root, 'rules-in/L0-1.json', JSON.stringify({ id: 'L0-1', title: '项目内规则' }))
  const link = join(root, 'intent')
  const type = tryLinkDir(join(root, 'rules-in'), link)
  if (type === '') {
    console.log('    (skip: 当前环境无权限创建 junction/软链)')
    return
  }
  const intent = byId(collect(root), 'intent')
  assert.equal(intent.status, 'ready')
  assert.equal(intent.coverage, 'full')
  assert.equal(intent.items.length, 1)
  assert.equal(intent.items[0].label, '项目内规则')
})

await check('A3. intent 里 *.json 条目经目录 junction 指向项目外目录 → 越界被拒，合法规则照读，不泄露外部内容', async () => {
  const root = makeTemp('coderef-edge-intent-file-')
  const outside = makeTemp('coderef-edge-outside-file-')
  put(outside, 'secret.json', JSON.stringify({ id: 'EXT-FILE-SECRET', title: '外部文件机密标题' }))
  put(root, 'intent/L0-ok.json', JSON.stringify({ id: 'L0-ok', title: '合法规则' }))
  // Windows 无文件软链权限（EPERM），用目录 junction（无需管理员）占住 intent 下的 *.json 条目：
  //   intent/evil.json -> outside（目录 junction，条目名符合 *.json 候选）
  //   intent/linked    -> outside（普通名目录 junction，模拟「经链接路径读取 intent/linked/secret.json」）
  // collectIntent 只枚举 intent 顶层的 *.json，并对每个候选做 realpath + insideRoot(dirReal)：
  // evil.json 的真实路径落在 outside → 必走「越界跳过」分支；linked 不会被递归枚举，secret.json 读不到。
  const evilType = tryLinkDir(outside, join(root, 'intent', 'evil.json'))
  if (evilType === '') {
    console.log('SKIP: 当前环境无法创建目录 junction/软链（缺权限），无法验证条目真实路径越界')
    return
  }
  const linkedType = tryLinkDir(outside, join(root, 'intent', 'linked'))
  assert.notEqual(linkedType, '', '目录 junction 可用时应能创建 intent/linked')
  const intent = byId(collect(root), 'intent')
  assert.deepEqual(intent.items.map(item => item.label), ['合法规则'], '只列出根内合法规则')
  const serialized = JSON.stringify(intent)
  assert.equal(serialized.includes('外部文件机密标题'), false, '不得泄露外部目录内 JSON 的标题')
  assert.equal(serialized.includes('EXT-FILE-SECRET'), false, '不得泄露外部目录内 JSON 的 id')
  assert.equal(serialized.includes('secret.json'), false, '不得把 intent/linked/secret.json 的外部文件名带进清单')
  assert.equal(serialized.includes(outside.replace(/\\/g, '\\\\')), false, '不得回传外部目录路径')
  const meta = metaMap(intent)
  assert.match(meta['越界跳过'], /1 个条目真实路径跑出项目根，已拒绝读取/)
  assert.equal(meta['规则数'], '1')
  assert.match(intent.summary, /另有 1 个条目越界被拒绝/)
  assert.equal(intent.relativePath, 'intent')
  // 有越界条目被拒说明覆盖不完整：如实记 partial/partial，同时在 summary/meta 明示原因。
  assert.equal(intent.status, 'partial')
  assert.equal(intent.coverage, 'partial')
})

await check('A3b. intent 只有越界 junction 条目 → partial/partial 且拒绝读取，不泄露外部内容', async () => {
  const root = makeTemp('coderef-edge-intent-only-outside-')
  const outside = makeTemp('coderef-edge-outside-only-')
  put(outside, 'secret.json', JSON.stringify({ id: 'EXT-ONLY-SECRET', title: '外部独占机密标题' }))
  mkdirSync(join(root, 'intent'), { recursive: true })
  const type = tryLinkDir(outside, join(root, 'intent', 'evil.json'))
  if (type === '') {
    console.log('SKIP: 当前环境无法创建目录 junction/软链（缺权限），无法验证纯越界入口被拒')
    return
  }
  const intent = byId(collect(root), 'intent')
  assert.equal(intent.status, 'partial', '只有越界条目时应 partial 而不是 ready/missing')
  assert.equal(intent.coverage, 'partial')
  assert.match(intent.summary, /拒绝读取/)
  assert.match(intent.summary, /1 个/)
  assert.match(intent.summary, /跑出了项目根/)
  assert.deepEqual(intent.items, [])
  const serialized = JSON.stringify(intent)
  assert.equal(serialized.includes('外部独占机密标题'), false, '不得泄露外部 JSON 标题')
  assert.equal(serialized.includes('EXT-ONLY-SECRET'), false, '不得泄露外部 rule id')
  assert.equal(serialized.includes('secret.json'), false, '不得带出外部目录内文件名')
  assert.equal(serialized.includes(outside.replace(/\\/g, '\\\\')), false, '不得回传外部目录路径')
  assert.match(metaMap(intent)['读取失败'], /跑出项目根/)
})

await check('A3c. 额外：单个 *.json 文件软链指向项目外文件（仅支持文件软链的环境）→ 同样越界跳过不读', async () => {
  const root = makeTemp('coderef-edge-intent-filelink-')
  const outside = makeTemp('coderef-edge-outside-filelink-')
  const secret = put(outside, 'secret.json', JSON.stringify({ id: 'EXT-LINK-SECRET', title: '外部软链机密标题' }))
  put(root, 'intent/L0-ok.json', JSON.stringify({ id: 'L0-ok', title: '合法规则' }))
  const type = tryLinkFile(secret, join(root, 'intent', 'evil.json'))
  if (type === '') {
    console.log('    (SKIP: 当前环境建不了文件软链，同一分支已由 A3/A3b 目录 junction 用例实际断言)')
    return
  }
  const intent = byId(collect(root), 'intent')
  assert.deepEqual(intent.items.map(item => item.label), ['合法规则'])
  const serialized = JSON.stringify(intent)
  assert.equal(serialized.includes('外部软链机密标题'), false)
  assert.equal(serialized.includes('EXT-LINK-SECRET'), false)
  assert.equal(serialized.includes(outside.replace(/\\/g, '\\\\')), false)
  assert.match(metaMap(intent)['越界跳过'], /1 个条目真实路径跑出项目根，已拒绝读取/)
  assert.equal(metaMap(intent)['规则数'], '1')
  assert.match(intent.summary, /另有 1 个条目越界被拒绝/)
  assert.equal(intent.status, 'ready')
})

await check('A4. intent 路径存在但不是目录 → partial，不说成「还没有规则」', async () => {
  const root = makeTemp('coderef-edge-intent-notdir-')
  put(root, 'intent', 'i am a file')
  const intent = byId(collect(root), 'intent')
  assert.equal(intent.status, 'partial')
  assert.equal(intent.coverage, 'partial')
  assert.match(intent.summary, /不是目录/)
  assert.equal(/还没有/.test(intent.summary), false)
})

console.log('\n# B. 状态口径：诚实 partial')

await check('B1. report-plain：index.html 被目录占名 → partial/partial，不说「还没有生成」', async () => {
  const root = makeTemp('coderef-edge-report-dir-')
  mkdirSync(join(root, '.coderef', 'report', 'plain', 'index.html'), { recursive: true })
  const item = byId(collect(root), 'report-plain')
  assert.equal(item.status, 'partial')
  assert.equal(item.coverage, 'partial')
  assert.match(item.summary, /读不了/)
  assert.match(item.summary, /不是普通文件/)
  assert.equal(/还没有生成/.test(item.summary), false)
  assert.equal('path' in item, false, '不可读的占名目录不得给 path')
  assert.ok(item.meta.some(m => m.label === '读取异常1' && /不是普通文件/.test(m.value)))
})

await check('B2. knowledge：identity.json 坏 JSON → partial/partial，不硬编码 ready/full', async () => {
  const root = makeTemp('coderef-edge-know-bad-identity-')
  put(root, '.coderef/arch/identity.json', '{broken json')
  put(root, '.coderef/index/coderef_kg_a.db', 'sqlite-bytes')
  const item = byId(collect(root), 'knowledge')
  assert.equal(item.status, 'partial')
  assert.equal(item.coverage, 'partial')
  assert.match(item.summary, /解析失败|读不了/)
  assert.match(metaMap(item)['架构身份解析'], /解析失败/)
  assert.ok(item.items.some(i => i.label === '架构身份' && i.status === 'partial'))
})

await check('B3. knowledge：identity.json 被目录占名 → partial（即使只有它存在也不是 missing）', async () => {
  const root = makeTemp('coderef-edge-know-dir-identity-')
  mkdirSync(join(root, '.coderef', 'arch', 'identity.json'), { recursive: true })
  const only = byId(collect(root), 'knowledge')
  assert.equal(only.status, 'partial')
  assert.equal(only.coverage, 'partial')
  assert.match(only.summary, /读不了|不是普通文件/)
  assert.equal(/还没有生成/.test(only.summary), false)
  assert.ok(only.meta.some(m => /不是普通文件/.test(m.value)))
})

await check('B4. memory：有效行与坏行混合 → partial/partial 并写明坏行数；占名目录也是 partial', async () => {
  const root = makeTemp('coderef-edge-memory-mixed-')
  put(root, '.coderef/dsh/memory-episodes.jsonl', [
    JSON.stringify({ id: 'e1', text: 'ok-1' }),
    'not-json',
    JSON.stringify({ id: 'e2', text: 'ok-2' }),
    '',
  ].join('\n'))
  const mixed = byId(collect(root), 'memory')
  assert.equal(mixed.status, 'partial')
  assert.equal(mixed.coverage, 'partial')
  const meta = metaMap(mixed)
  assert.equal(meta['操作记忆条数'], '2')
  assert.match(meta['读不出的行'], /1 行/)
  assert.match(mixed.summary, /另有 1 行读不出/)
  assert.ok(mixed.items.some(i => i.label.includes('memory-episodes.jsonl') && i.status === 'partial'))

  const root2 = makeTemp('coderef-edge-memory-dir-')
  mkdirSync(join(root2, '.coderef', 'dsh', 'memory-episodes.jsonl'), { recursive: true })
  const dirCase = byId(collect(root2), 'memory')
  assert.equal(dirCase.status, 'partial')
  assert.equal(dirCase.coverage, 'partial')
  assert.equal(/还没有/.test(dirCase.summary), false)
  assert.ok(dirCase.meta.some(m => /不是普通文件/.test(m.value)))
})

await check('B5. memory：episodes 超过 256KB 被截断 → partial 且注明仅统计前 256KB', async () => {
  const root = makeTemp('coderef-edge-memory-big-')
  const first = JSON.stringify({ id: 'e1', text: 'ok' })
  // 第二行很长且被截断在中间：混入坏行 + truncated，应 partial。
  const huge = JSON.stringify({ id: 'e2', text: 'x'.repeat(MAX_READ_BYTES + 1024) })
  put(root, '.coderef/dsh/memory-episodes.jsonl', `${first}\n${huge}\n`)
  const item = byId(collect(root), 'memory')
  assert.equal(item.status, 'partial')
  assert.equal(item.coverage, 'partial')
  const meta = metaMap(item)
  assert.match(meta['操作记忆条数'], /仅统计前/)
  assert.match(item.summary, /仅统计前/)
})

await check('B6. intent：全部规则 JSON 解析失败 → partial/partial，不硬编码 ready', async () => {
  const root = makeTemp('coderef-edge-intent-allbad-')
  put(root, 'intent/L0-a.json', '{oops')
  put(root, 'intent/L0-b.json', 'also not json')
  const item = byId(collect(root), 'intent')
  assert.equal(item.status, 'partial')
  assert.equal(item.coverage, 'partial')
  assert.match(metaMap(item)['读不出的规则'], /2 条/)
  assert.match(item.summary, /2 条 JSON 读不出/)
  assert.ok(item.items.every(i => i.status === 'partial'))
})

await check('B7. wiki：docs/wiki 是文件（读不了）→ partial；深层目录被深度上限挡住 → partial + 枚举上限', async () => {
  const root = makeTemp('coderef-edge-wiki-file-')
  put(root, 'docs/wiki', 'not a dir')
  const fileCase = byId(collect(root), 'wiki')
  assert.equal(fileCase.status, 'partial')
  assert.equal(fileCase.coverage, 'partial')
  assert.equal(/还没有生成/.test(fileCase.summary), false)

  const root2 = makeTemp('coderef-edge-wiki-depth-')
  put(root2, 'docs/wiki/top.md', '# top')
  put(root2, 'docs/wiki/a/b/c/d/e/f/deep.md', '# deep')
  const deep = byId(collect(root2), 'wiki')
  assert.equal(deep.status, 'partial', '深度截断不能称 ready')
  assert.equal(deep.coverage, 'partial')
  const meta = metaMap(deep)
  assert.match(meta['枚举上限'], /深度/)
  assert.equal(meta['文档数'], '1')
  assert.match(deep.summary, /上限/)
})

await check('B8. wiki：.last-update.json 坏 JSON → partial/partial', async () => {
  const root = makeTemp('coderef-edge-wiki-update-')
  put(root, 'docs/wiki/top.md', '# top')
  put(root, 'docs/wiki/.last-update.json', '{bad')
  const item = byId(collect(root), 'wiki')
  assert.equal(item.status, 'partial')
  assert.equal(item.coverage, 'partial')
  assert.ok(item.meta.some(m => m.label === '.last-update.json' && /读不出/.test(m.value)))
})

await check('B9. audit：超过 256KB 被截断且解析不完整 → partial，不归因为「不是合法 JSON」', async () => {
  const root = makeTemp('coderef-edge-audit-big-broken-')
  const head = '{"findings":['
  const item = JSON.stringify({ severity: 'high', title: 'x'.repeat(200) })
  let body = head
  let i = 0
  while (Buffer.byteLength(body, 'utf8') < MAX_READ_BYTES + 5000) {
    body += `${i === 0 ? '' : ','}${item}`
    i += 1
  }
  // 不闭合：截断处不是完整 JSON。
  put(root, '.coderef/audit_findings_big.json', body)
  const audit = byId(collect(root), 'audit')
  assert.equal(audit.status, 'partial')
  assert.equal(audit.coverage, 'partial')
  assert.match(audit.summary, /超过|过大/)
  assert.match(audit.summary, /仅读取前/)
  assert.equal(/不是合法 JSON|解析失败|损坏/.test(audit.summary), false, '大文件截断不得谎称 JSON 损坏')
  const meta = metaMap(audit)
  assert.match(meta['读取'], /仅读取前/)
  assert.equal('解析' in meta, false)
  assert.equal('高危' in meta, false, '无法完整统计时不得给出统计数字')
})

await check('B10. audit：超过 256KB 但截断前恰可解析 → partial，summary 明说数字不完整', async () => {
  const root = makeTemp('coderef-edge-audit-big-parsable-')
  const json = JSON.stringify({ findings: [{ severity: 'high', title: '甲' }] })
  const pad = MAX_READ_BYTES - Buffer.byteLength(json, 'utf8')
  assert.ok(pad > 0)
  put(root, '.coderef/audit_findings_big.json', `${json}${' '.repeat(pad)}TRAILING-GARBAGE`)
  const audit = byId(collect(root), 'audit')
  assert.equal(audit.status, 'partial')
  assert.equal(audit.coverage, 'partial')
  assert.match(audit.summary, /不完整|不是完整数字/)
  assert.match(audit.summary, /仅读取前/)
  assert.match(metaMap(audit)['读取'], /仅读取前/)
})

await check('B11. audit：超过 50 份匹配文件时仍选到真正最新的一份（不被字典序先截断丢掉）', async () => {
  const root = makeTemp('coderef-edge-audit-many-')
  const old = new Date('2026-01-01T00:00:00Z')
  const newest = new Date('2026-12-30T00:00:00Z')
  const total = MAX_SCAN_FILES + 10
  for (let i = 0; i < total; i += 1) {
    const name = `audit_findings_${String(i).padStart(3, '0')}.json`
    const mtime = i === total - 1 ? newest : old
    put(root, `.coderef/${name}`, JSON.stringify({ findings: [{ severity: i === total - 1 ? 'high' : 'low', title: `t${i}` }] }), mtime)
  }
  const audit = byId(collect(root), 'audit')
  assert.equal(audit.path, join(root, '.coderef', `audit_findings_${String(total - 1).padStart(3, '0')}.json`), '最新一份文件名后缀最大且 mtime 最新')
  assert.equal(audit.updatedAt, newest.getTime())
  assert.equal(audit.status, 'ready')
  assert.equal(audit.coverage, 'full')
  const meta = metaMap(audit)
  assert.equal(meta['发现总数'], '1')
  assert.equal(meta['高危'], '1', '必须统计到真正最新那份的 findings')
})

await check('B12. canvas：超过 50 份画布时按 mtime 取最新，最新在字典序末尾也不丢', async () => {
  const root = makeTemp('coderef-edge-canvas-many-')
  const old = new Date('2026-01-01T00:00:00Z')
  const newest = new Date('2026-12-30T00:00:00Z')
  const total = MAX_SCAN_FILES + 10
  for (let i = 0; i < total; i += 1) {
    const name = `canvas_${String(i).padStart(3, '0')}.html`
    put(root, `.coderef/canvas/${name}`, canvasHtml(`画布${i}`), i === total - 1 ? newest : old)
  }
  const canvas = byId(collect(root), 'canvas')
  const latestName = `canvas_${String(total - 1).padStart(3, '0')}.html`
  assert.equal(canvas.status, 'ready')
  assert.equal(canvas.relativePath, `.coderef/canvas/${latestName}`)
  assert.equal(canvas.updatedAt, newest.getTime())
  assert.equal(canvas.items[0].label, latestName)
  assert.equal(metaMap(canvas)['画布份数'], String(total))
})

console.log('\n# C. 全缺不回归')

await check('C1. 空项目根仍 8 条全 missing、counts 自洽', async () => {
  const root = makeTemp('coderef-edge-empty-')
  assert.deepEqual(readdirSync(root), [])
  const result = collect(root)
  assert.equal(result.ok, true)
  assert.equal(result.artifacts.length, 8)
  assert.deepEqual(result.counts, { ready: 0, partial: 0, draft: 0, missing: 8, total: 8 })
  for (const item of result.artifacts) {
    assert.equal(item.status, 'missing', `${item.id} 应 missing`)
    assert.equal(item.coverage, 'none')
  }
})

console.log(`\n${passed} checks passed`)
