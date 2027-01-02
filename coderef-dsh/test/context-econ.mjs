/**
 * 上下文经济学度量（6.6.40）：
 *
 * 钉住：
 *   - estimateTokens：4 字符 ≈ 1 token 的粗估，非法输入 → null；
 *   - economicsOf：三路成本与比值；分母 0/缺失 → null（不编比值）；
 *   - measureProject：读最新 audit_findings_*.json，兼容数组与 {findings}；统计被引源文件字节；
 *     根外路径/不存在文件不计入；没有 findings → ok:false 且说清原因（不编数字）；
 *   - CLI `scripts/context-econ.mjs --json`：走真实 pre-step 装配出样例注入，输出的
 *     injectionBytes 与文本字节一致，三路比值自洽；无审计数据时退出码 2。
 *   - 配对 A/B（6.7.2）：summarizePairedAb 与 --pairs CLI 汇总（只统计，不声称结果）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { economicsOf, estimateTokens, measureProject, summarizePairedAb } from '../src/report/context-econ.js'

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

await check('estimateTokens：4 字节 ≈ 1 token（量级粗估）；非法输入 → null', () => {
  assert.equal(estimateTokens(0), 0)
  assert.equal(estimateTokens(8), 2)
  assert.equal(estimateTokens(7), 2)
  assert.equal(estimateTokens(-1), null)
  assert.equal(estimateTokens(NaN), null)
  assert.equal(estimateTokens('12'), null)
})

await check('economicsOf：三路字节成本与比值（注入 ÷ 工具 / 注入 ÷ 原文），三路同一单位', () => {
  const r = economicsOf({ injectionBytes: 400, toolBytes: 2000, rawBytes: 8000 })
  assert.equal(r.injectionBytes, 400)
  assert.equal(r.toolBytes, 2000)
  assert.equal(r.rawBytes, 8000)
  assert.equal(r.injectionTokens, 100)
  assert.equal(r.toolTokens, 500)
  assert.equal(r.rawTokens, 2000)
  assert.equal(r.injectionVsTool, 0.2)
  assert.equal(r.injectionVsRaw, 0.05)
})

await check('economicsOf：分母缺失/为 0 → null；非数字/负数按缺失处理（不编比值）', () => {
  const zero = economicsOf({ injectionBytes: 100, toolBytes: 0, rawBytes: 500 })
  assert.equal(zero.injectionVsTool, null)
  assert.equal(zero.injectionVsRaw, 0.2)
  const nothing = economicsOf({})
  assert.deepEqual(
    { a: nothing.injectionBytes, b: nothing.toolBytes, c: nothing.rawBytes, r1: nothing.injectionVsTool, r2: nothing.injectionVsRaw },
    { a: null, b: null, c: null, r1: null, r2: null },
  )
  const bad = economicsOf({ injectionBytes: -5, toolBytes: 'x', rawBytes: 10 })
  assert.equal(bad.injectionBytes, null)
  assert.equal(bad.toolBytes, null)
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
  assert.equal(m.findingsBytes, Buffer.byteLength(json, 'utf8'), 'findingsBytes 必须是 UTF-8 字节数（含中文时 > 字符串长度）')
  assert.notEqual(m.findingsBytes, json.length, '夹具含中文：字节数应大于 UTF-16 码元数，防止回退成 text.length')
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

await check('超过 256KB 上限 / 非法 JSON → ok:false 且说明原因（不静默报 0）', () => {
  const bigRoot = makeTemp('coderef-econ-big-')
  put(bigRoot, '.coderef/audit_findings_big.json', JSON.stringify([{ severity: 'high', desc: 'x'.repeat(300 * 1024) }]))
  put(bigRoot, 'a.js', 'a')
  const big = measureProject(bigRoot)
  assert.equal(big.ok, false, '超过读数上限不得返回 ok:true + findingCount:0')
  assert.match(big.reason, /超过.*上限|未计量/)

  const badRoot = makeTemp('coderef-econ-badjson-')
  put(badRoot, '.coderef/audit_findings_bad.json', '{not-json')
  const bad = measureProject(badRoot)
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /JSON/)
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

await check('--json：样例注入来自真实 pre-step 装配（字节数 > 0），三路同单位、比值与输出一致', () => {
  const root = makeTemp('coderef-econ-cli-')
  put(root, 'src/a.js', 'a'.repeat(80))
  put(root, '.coderef/audit_findings_1.json', JSON.stringify([{ severity: 'high', file_path: 'src/a.js', title: '审计标题' }]))
  const r = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.measured.ok, true)
  assert.ok(out.injectionBytes > 0, '注入字节数应为正数')
  assert.equal(out.economics.injectionBytes, out.injectionBytes)
  assert.equal(out.economics.toolBytes, out.measured.findingsBytes)
  assert.equal(out.economics.rawBytes, out.measured.rawBytes)
  assert.equal(out.economics.injectionVsRaw, Math.round((out.injectionBytes / out.measured.rawBytes) * 100) / 100)
})

await check('没有审计数据：退出码 2，stderr 说明原因（不打印假数字）', () => {
  const root = makeTemp('coderef-econ-cli-empty-')
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /context-econ:/)
  assert.equal(r.stdout.trim(), '')
})

console.log('\n# 4. 配对 A/B 汇总（6.7.2 / astra-playbook 配对协议）')

await check('summarizePairedAb：配对差 = A − B；均值/中位数/通过率；缺字段的指标跳过不补 0', () => {
  const pairs = [
    { A: { ms: 120, toolCalls: 4, outputTokens: 300, uncachedInputTokens: 5000, passed: true }, B: { ms: 200, toolCalls: 6, outputTokens: 500, uncachedInputTokens: 5100, passed: true } },
    { A: { ms: 100, toolCalls: 3, outputTokens: 250, uncachedInputTokens: 4800, passed: true }, B: { ms: 180, toolCalls: 6, outputTokens: 600, uncachedInputTokens: 4900, passed: false } },
    { A: { ms: 140, passed: false }, B: { ms: 160, passed: true } },
    'not-a-pair',
  ]
  const s = summarizePairedAb(pairs)
  assert.equal(s.total, 4)
  assert.equal(s.valid, 3)
  assert.equal(s.dropped, 1)
  assert.equal(s.metrics.ms.n, 3)
  assert.equal(s.metrics.ms.aMean, 120)
  assert.equal(s.metrics.ms.bMean, 180)
  assert.equal(s.metrics.ms.meanDiff, -60)
  assert.equal(s.metrics.ms.medianDiff, -80, '差值 [-80,-80,-20] 的中位数是 -80')
  assert.equal(s.metrics.toolCalls.n, 2, '缺字段的对不计入该指标')
  assert.equal(s.metrics.toolCalls.meanDiff, -2.5)
  assert.equal(s.metrics.outputTokens.n, 2)
  assert.equal(s.metrics.outputTokens.meanDiff, -275)
  assert.equal(s.pass.n, 3)
  assert.equal(s.pass.aPassed, 2)
  assert.equal(s.pass.bPassed, 2)
  assert.equal(s.pass.aRate, 0.67)
  assert.equal(s.pass.diff, 0)
})

await check('summarizePairedAb：通过率差值先算再取整（2/3 vs 1/3 → 0.33，不是 0.67−0.33=0.34）', () => {
  const pairs = [
    { A: { passed: true }, B: { passed: true } },
    { A: { passed: true }, B: { passed: false } },
    { A: { passed: false }, B: { passed: false } },
  ]
  const s = summarizePairedAb(pairs)
  assert.equal(s.pass.aRate, 0.67)
  assert.equal(s.pass.bRate, 0.33)
  assert.equal(s.pass.diff, 0.33, '差值应先算 (2-1)/3=0.333… 再四舍五入')
})

await check('summarizePairedAb：数组形 A/B 计 dropped；负数指标不计入（不污染均值）', () => {
  const s = summarizePairedAb([
    { A: [], B: {} },
    { A: { ms: -5 }, B: { ms: 10 } },
    { A: { ms: 10 }, B: { ms: 20 } },
  ])
  assert.equal(s.total, 3)
  assert.equal(s.valid, 2)
  assert.equal(s.dropped, 1, 'A 是数组 → 不算有效对')
  assert.equal(s.metrics.ms.n, 1, '负数 ms 的那对不进入该指标')
  assert.equal(s.metrics.ms.meanDiff, -10)
})

await check('summarizePairedAb：空输入/全无效 → 计数 0、均值 null（不编数）', () => {
  for (const input of [[], null, [null, 42, {}]]) {
    const s = summarizePairedAb(input)
    assert.equal(s.metrics.ms.n, 0)
    assert.equal(s.metrics.ms.aMean, null)
    assert.equal(s.metrics.ms.meanDiff, null)
    assert.equal(s.pass.n, 0)
    assert.equal(s.pass.aRate, null)
    assert.equal(s.pass.diff, null)
  }
})

await check('CLI --pairs：输出汇总（表 / --json 可机读）；缺文件参数或坏文件退出 2', () => {
  const pairsFile = join(makeTemp('coderef-econ-pairs-'), 'pairs.json')
  writeFileSync(pairsFile, JSON.stringify([
    { A: { ms: 100, outputTokens: 300, passed: true }, B: { ms: 150, outputTokens: 450, passed: true } },
    { A: { ms: 130, outputTokens: 320, passed: false }, B: { ms: 120, outputTokens: 400, passed: true } },
  ]), 'utf8')
  const r = spawnSync(process.execPath, [SCRIPT, '--pairs', pairsFile, '--json'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.total, 2)
  assert.equal(out.metrics.ms.meanDiff, -20)
  assert.equal(out.pass.aRate, 0.5)
  assert.equal(out.pass.bRate, 1)
  const table = spawnSync(process.execPath, [SCRIPT, '--pairs', pairsFile], { encoding: 'utf8' })
  assert.equal(table.status, 0)
  assert.match(table.stdout, /配对 A\/B 汇总/)
  assert.match(table.stdout, /功能通过/)
  // 6.7.3：等号写法 --pairs=<file> 也要识别（不能落到默认模式去量 cwd）。
  const eq = spawnSync(process.execPath, [SCRIPT, `--pairs=${pairsFile}`, '--json'], { encoding: 'utf8' })
  assert.equal(eq.status, 0, eq.stderr)
  assert.equal(JSON.parse(eq.stdout).total, 2)

  const missingArg = spawnSync(process.execPath, [SCRIPT, '--pairs'], { encoding: 'utf8' })
  assert.equal(missingArg.status, 2)
  const badFile = spawnSync(process.execPath, [SCRIPT, '--pairs', join(makeTemp('coderef-econ-pairs-bad-'), 'nope.json')], { encoding: 'utf8' })
  assert.equal(badFile.status, 2)
  assert.match(badFile.stderr, /context-econ:/)
  const notArray = join(makeTemp('coderef-econ-pairs-obj-'), 'obj.json')
  writeFileSync(notArray, JSON.stringify({ A: {}, B: {} }), 'utf8')
  const obj = spawnSync(process.execPath, [SCRIPT, '--pairs', notArray], { encoding: 'utf8' })
  assert.equal(obj.status, 2)
  assert.match(obj.stderr, /JSON 数组/)
})

console.log(`\n${passed} checks passed`)
