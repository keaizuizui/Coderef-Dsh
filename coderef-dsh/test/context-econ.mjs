/**
 * 上下文经济学度量（6.6.40）：
 *
 * 钉住：
 *   - estimateTokens：4 字符 ≈ 1 token 的粗估，非法输入 → null；
 *   - economicsOf：三路成本与比值；分母 0/缺失 → null（不编比值）；
 *   - measureProject：读最新 audit_findings_*.json，兼容数组与 {findings}；统计被引源文件字节；
 *     根外路径/不存在文件不计入；没有 findings → ok:false 且说清原因（不编数字）；
 *   - CLI `scripts/context-econ.mjs --json`：走真实 pre-step 装配出样例注入，输出的
 *     injectionChars 与文本一致，三路比值自洽；无审计数据时退出码 2。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { economicsOf, estimateTokens, measureProject } from '../src/report/context-econ.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'context-econ.mjs')

const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

function put(root, rel, content) {
  const file = join(root, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  return file
}

console.log('\n# 1. 估算与比值（纯函数）')

await check('estimateTokens：4 字符 ≈ 1 token；非法输入 → null', () => {
  assert.equal(estimateTokens(0), 0)
  assert.equal(estimateTokens(8), 2)
  assert.equal(estimateTokens(7), 2)
  assert.equal(estimateTokens(-1), null)
  assert.equal(estimateTokens(NaN), null)
  assert.equal(estimateTokens('12'), null)
})

await check('economicsOf：三路成本与比值（注入 ÷ 工具 / 注入 ÷ 原文）', () => {
  const r = economicsOf({ injectionChars: 400, toolChars: 2000, rawChars: 8000 })
  assert.equal(r.injectionTokens, 100)
  assert.equal(r.toolTokens, 500)
  assert.equal(r.rawTokens, 2000)
  assert.equal(r.injectionVsTool, 0.2)
  assert.equal(r.injectionVsRaw, 0.05)
})

await check('economicsOf：分母缺失/为 0 → null；非数字/负数按缺失处理（不编比值）', () => {
  const zero = economicsOf({ injectionChars: 100, toolChars: 0, rawChars: 500 })
  assert.equal(zero.injectionVsTool, null)
  assert.equal(zero.injectionVsRaw, 0.2)
  const nothing = economicsOf({})
  assert.deepEqual(
    { a: nothing.injectionChars, b: nothing.toolChars, c: nothing.rawChars, r1: nothing.injectionVsTool, r2: nothing.injectionVsRaw },
    { a: null, b: null, c: null, r1: null, r2: null },
  )
  const bad = economicsOf({ injectionChars: -5, toolChars: 'x', rawChars: 10 })
  assert.equal(bad.injectionChars, null)
  assert.equal(bad.toolChars, null)
  assert.equal(bad.injectionVsRaw, null)
})

console.log('\n# 2. 项目度量（measureProject）')

await check('兼容顶层数组 findings：计数、JSON 字节、被引源文件合计字节', () => {
  const root = makeTemp('coderef-econ-arr-')
  put(root, 'src/a.js', 'a'.repeat(100))
  put(root, 'src/b.js', 'b'.repeat(50))
  const json = JSON.stringify([
    { rule_id: 'R1', severity: 'high', file_path: 'src/a.js', line: 1 },
    { rule_id: 'R2', severity: 'medium', file_path: 'src/a.js', line: 2 },
    { rule_id: 'R3', severity: 'low', file_path: 'src/b.js', line: 3 },
    { rule_id: 'R4', severity: 'info', title: '无文件项' },
  ])
  put(root, '.coderef/audit_findings_20261230.json', json)
  const m = measureProject(root)
  assert.equal(m.ok, true)
  assert.equal(m.findingCount, 4)
  assert.equal(m.high, 1)
  assert.equal(m.medium, 1)
  assert.equal(m.low, 2, 'low + info 归到低优先（info 不算中高）')
  assert.equal(m.findingsBytes, json.length)
  assert.equal(m.rawFiles, 2, '同一文件出现两次只算一个')
  assert.equal(m.rawBytes, 150)
  assert.deepEqual(m.rawFileList.map(f => f.path).sort(), ['src/a.js', 'src/b.js'])
})

await check('兼容 {findings:[...]} 形状；根外路径（../）与不存在的文件不计入', () => {
  const root = makeTemp('coderef-econ-obj-')
  put(root, 'src/real.js', 'x'.repeat(30))
  const json = JSON.stringify({
    findings: [
      { severity: 'high', file_path: 'src/real.js' },
      { severity: 'high', file_path: '../outside.js' },
      { severity: 'high', file_path: 'src/gone.js' },
    ],
  })
  put(root, '.coderef/audit_findings_x.json', json)
  const m = measureProject(root)
  assert.equal(m.ok, true)
  assert.equal(m.findingCount, 3)
  assert.equal(m.rawFiles, 1)
  assert.equal(m.rawBytes, 30)
  assert.deepEqual(m.rawFileList.map(f => f.path), ['src/real.js'])
  assert.match(m.findingsFile, /^\.coderef\/audit_findings_x\.json$/)
})

await check('取 mtime 最新的 findings；没有 .coderef 或没有 findings → ok:false 且说清原因', () => {
  const empty = makeTemp('coderef-econ-empty-')
  assert.equal(measureProject(empty).ok, false)
  assert.match(measureProject(empty).reason, /没有 \.coderef|还没跑过审计/)
  put(empty, '.coderef/scorecard.json', '{}')
  assert.equal(measureProject(empty).ok, false)
  assert.match(measureProject(empty).reason, /audit_findings/)

  const root = makeTemp('coderef-econ-new-')
  put(root, '.coderef/audit_findings_old.json', JSON.stringify([{ severity: 'high', file_path: 'a.js' }]))
  put(root, 'a.js', 'a')
  assert.equal(measureProject(root).findingCount, 1)
  // 新文件（后写）应被选中：mtime 通常更晚（同一毫秒内至少文件名字典序无关，这里 sleep 保证）
  const later = join(root, '.coderef', 'audit_findings_new.json')
  writeFileSync(later, JSON.stringify([{ severity: 'high' }, { severity: 'low' }]), 'utf8')
  const future = new Date(Date.now() + 60000)
  // 用 utimes 把新文件 mtime 拨到未来，避免 mtime 精度竞争
  utimesSync(later, future, future)
  const again = measureProject(root)
  assert.equal(again.findingsFile, '.coderef/audit_findings_new.json')
  assert.equal(again.findingCount, 2)
})

console.log('\n# 3. CLI（scripts/context-econ.mjs）')

await check('--json：样例注入来自真实 pre-step 装配（字符数 > 0），三路比值与输出一致', () => {
  const root = makeTemp('coderef-econ-cli-')
  put(root, 'src/a.js', 'a'.repeat(80))
  put(root, '.coderef/audit_findings_1.json', JSON.stringify([{ severity: 'high', file_path: 'src/a.js' }]))
  const r = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.measured.ok, true)
  assert.ok(out.injectionChars > 0, '注入字符数应为正数')
  assert.equal(out.economics.injectionChars, out.injectionChars)
  assert.equal(out.economics.toolChars, out.measured.findingsBytes)
  assert.equal(out.economics.rawChars, out.measured.rawBytes)
  assert.equal(out.economics.injectionVsRaw, Math.round((out.injectionChars / out.measured.rawBytes) * 100) / 100)
})

await check('没有审计数据：退出码 2，stderr 说明原因（不打印假数字）', () => {
  const root = makeTemp('coderef-econ-cli-empty-')
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /context-econ:/)
  assert.equal(r.stdout.trim(), '')
})

console.log(`\n${passed} checks passed`)
