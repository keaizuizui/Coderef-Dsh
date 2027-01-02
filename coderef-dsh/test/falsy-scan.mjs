/**
 * 「显式 0 被当缺省」观察扫描（falsy-scan，6.7.4 / astra-playbook ② 的最可控试点）：
 *
 * 钉住：
 *   - 只命中 `<计数/阈值类标识符> || <数字>`（JS/TS）：limit / page / timeout / maxRetries / queryLimit 等；
 *   - 不命中：`??`、字符串默认值、非计数类名字（account）、注释 / 字符串里的文本、`if (!flag)` 无默认数字；
 *   - maskJsLine 只抹字符串与行注释、不改长度（列位置不变）；
 *   - scanProject：跳过 node_modules/.git/dist 等与 >256KB 文件，相对路径、行号、snippet 正确；
 *   - CLI --json 可机读、人读输出明确「观察候选/未确认/不是 findings」、无项目根退出 2。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FALSY_MAX_BYTES, maskJsLine, scanLine, scanProject } from '../src/report/falsy-scan.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'falsy-scan.mjs')

const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

function put(root, rel, content) {
  const file = join(root, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  return file
}

console.log('\n# 1. 窄匹配（scanLine）')

await check('命中：计数/阈值类名字 || 数字（含成员访问、驼峰后缀、纯小写）', () => {
  const hits = scanLine('const limit = opts.limit || 100')
  assert.deepEqual(hits, [{ name: 'opts.limit', defaultValue: '100' }])
  assert.equal(scanLine('const page = req.query.page || 1').length, 1)
  assert.equal(scanLine('const timeout = options.timeout || 5000').length, 1)
  assert.equal(scanLine('const maxRetries = opt.maxRetries || 3')[0].name, 'opt.maxRetries')
  assert.equal(scanLine('const queryLimit = cfg.queryLimit || 20')[0].name, 'cfg.queryLimit')
  assert.equal(scanLine('const size = pageSize || 25.5')[0].defaultValue, '25.5')
})

await check('不命中：??、字符串默认值、非计数名字、无默认数字、注释与字符串里', () => {
  assert.deepEqual(scanLine('const limit = opts.limit ?? 10'), [], '?? 不塌缩 false/0，不能报')
  assert.deepEqual(scanLine("const name = opts.name || 'anonymous'"), [], '字符串默认值不报')
  assert.deepEqual(scanLine("const limit = opts.limit || '10'"), [], '字符串默认不是数字不报')
  assert.deepEqual(scanLine('const account = opts.account || 5'), [], 'account 不是计数词（避免子串误伤）')
  assert.deepEqual(scanLine('const total = count || limit'), [], '没跟数字字面量不报')
  assert.deepEqual(scanLine('if (!count) return'), [], 'if(!x) 不报')
  assert.deepEqual(scanLine('// const limit = opts.limit || 100'), [], '行注释里不报')
  assert.deepEqual(scanLine('const s = "limit || 100"'), [], '字符串里不报')
})

await check('maskJsLine：只抹字符串与行注释、长度不变；转义引号安全', () => {
  const raw = 'const a = "x || 1"; // limit || 100'
  const masked = maskJsLine(raw)
  assert.equal(masked.length, raw.length, '长度/列位置保持不变')
  assert.equal(masked.includes('|| 1'), false)
  assert.equal(masked.includes('|| 100'), false)
  assert.equal(masked.startsWith('const a = "'), true, '引号本身保留')
  const esc = maskJsLine("const s = 'a\\' || 1'")
  assert.equal(esc.length, "const s = 'a\\' || 1'".length)
  assert.equal(esc.includes('||'), false)
})

console.log('\n# 2. 项目扫描（scanProject）')

await check('只扫 JS/TS、跳过忽略目录与隐藏目录、跳过 >256KB 文件；路径/行号/snippet 正确', () => {
  const root = makeTemp('coderef-falsy-')
  put(root, 'src/a.js', [
    'const x = 1',
    'const limit = opts.limit || 100',
    'const ok = name || "x"',
    'const page = req.query.page || 1',
  ].join('\n'))
  put(root, 'src/ok.ts', 'const timeout = cfg.timeout ?? 3000\n')
  put(root, 'node_modules/pkg/index.js', 'const limit = o.limit || 10\n')
  put(root, 'dist/b.js', 'const page = p.page || 1\n')
  put(root, '.hidden/c.js', 'const page = p.page || 1\n')
  put(root, 'README.md', 'const limit = o.limit || 10\n')
  put(root, 'src/big.js', `const limit = o.limit || 10\n${'x'.repeat(FALSY_MAX_BYTES + 10)}`)
  const r = scanProject(root)
  assert.equal(r.ok, true)
  assert.equal(r.skippedLarge, 1, '大文件被跳过并计数')
  assert.equal(r.scannedFiles, 2, '只扫 src/a.js 与 src/ok.ts')
  assert.deepEqual(r.candidates.map(c => `${c.file}:${c.line} ${c.name}||${c.defaultValue}`), [
    'src/a.js:2 opts.limit||100',
    'src/a.js:4 req.query.page||1',
  ])
  assert.match(r.candidates[0].snippet, /opts\.limit \|\| 100/)
})

await check('不存在的根 / 空根 → ok:false 且说清原因', () => {
  assert.equal(scanProject('').ok, false)
  const missing = scanProject(join(makeTemp('coderef-falsy-miss-'), 'nope'))
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /不可访问|不是目录/)
})

await check('规则本体门禁（6.7.5）：默认读 FALSY-01（observed）；未登记 / deprecated / 非 observation → disabled 不扫描', () => {
  const root = makeTemp('coderef-falsy-rule-')
  put(root, 'src/a.js', 'const limit = opts.limit || 100\n')
  const normal = scanProject(root)
  assert.equal(normal.disabled, false)
  assert.deepEqual(normal.rule, { id: 'FALSY-01', status: 'observed', kind: 'observation' })
  assert.equal(normal.candidates.length, 1)

  const missing = scanProject(root, { lookup: () => null })
  assert.equal(missing.ok, true)
  assert.equal(missing.disabled, true)
  assert.equal(missing.rule, null)
  assert.equal(missing.scannedFiles, 0)
  assert.deepEqual(missing.candidates, [])

  const deprecated = scanProject(root, { lookup: () => ({ id: 'FALSY-01', kind: 'observation', status: 'deprecated' }) })
  assert.equal(deprecated.disabled, true)
  assert.deepEqual(deprecated.candidates, [])

  const wrongKind = scanProject(root, { lookup: () => ({ id: 'FALSY-01', kind: 'guard', status: 'observed' }) })
  assert.equal(wrongKind.disabled, true)
  assert.deepEqual(wrongKind.candidates, [])

  // m3：lookup 返回 undefined（如 () => undefined 或 Map.get 缺失键）不抛 TypeError，等价于未登记
  const undef = scanProject(root, { lookup: () => undefined })
  assert.equal(undef.ok, true)
  assert.equal(undef.disabled, true)
  assert.equal(undef.rule, null)
  assert.deepEqual(undef.candidates, [])
  const mapMiss = scanProject(root, { lookup: id => new Map().get(id) })
  assert.equal(mapMiss.ok, true)
  assert.equal(mapMiss.disabled, true)
  assert.equal(mapMiss.rule, null)

  // m3：lookup 返回非对象（字符串/数字）不抛、不产出空字段 rule
  const str = scanProject(root, { lookup: () => 'FALSY-01' })
  assert.equal(str.disabled, true)
  assert.equal(str.rule, null)
  const num = scanProject(root, { lookup: () => 7 })
  assert.equal(num.disabled, true)
  assert.equal(num.rule, null)
  assert.equal(JSON.stringify(num).includes('undefined'), false)

  // m4：observation 但 status=active（误写）同样 disabled，与 CLI 文案「不是 observed 就不扫」一致
  const obsActive = scanProject(root, { lookup: () => ({ id: 'FALSY-01', kind: 'observation', status: 'active' }) })
  assert.equal(obsActive.ok, true)
  assert.equal(obsActive.disabled, true)
  assert.deepEqual(obsActive.candidates, [])
  assert.equal(obsActive.rule.status, 'active', '报告里如实回显本体登记的状态')

  // 只有 observation/observed 才真正扫描；options 传 null 走默认 getRule
  const viaNull = scanProject(root, null)
  assert.equal(viaNull.disabled, false)
  assert.equal(viaNull.candidates.length, 1)
})

console.log('\n# 3. CLI（scripts/falsy-scan.mjs）')

await check('--json 可机读；人读输出明确「观察候选 / 不是 findings」；根不存在退出 2', () => {
  const root = makeTemp('coderef-falsy-cli-')
  put(root, 'src/a.js', 'const limit = opts.limit || 100\n')
  const j = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(j.status, 0, j.stderr)
  const out = JSON.parse(j.stdout)
  assert.equal(out.ok, true)
  assert.equal(out.candidates.length, 1)

  const text = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(text.status, 0)
  assert.match(text.stdout, /观察候选/)
  assert.match(text.stdout, /不是 findings/)
  assert.match(text.stdout, /src\/a\.js:1/)

  const missing = spawnSync(process.execPath, [SCRIPT, join(root, 'nope')], { encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /falsy-scan:/)
})

console.log(`\n${passed} checks passed`)
