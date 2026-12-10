/**
 * 人话报告页生成器：把「幂等 / 失败不留半截 / 不给死链」三条真的验到。
 *
 * 为什么这三条要单独成文件：它们是生成器唯一会伤到用户的地方——
 *   - 不幂等 → 每轮产出不同字节，没人能判断「这页是不是最新的」；
 *   - 写失败留半截 → 用户点开是残缺页面，比没有更糟；
 *   - 链到不存在的文件 → 侧栏指着一个打不开的地址。
 * 其余行为（有数据才生成、带新鲜度说明）在 gov-confirm-and-report.mjs 里已有覆盖。
 */
import assert from 'node:assert/strict'
import * as realFs from 'node:fs'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPlainReportWriter, describePlainReport } from '../src/report/plain-page.js'
import { createReportProbe } from '../src/resident/report-probe.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const quiet = { warn() {}, info() {}, debug() {} }

const FINDINGS = [
  { severity: 'medium', kind: 'quality', title: '同一段代码抄了两份', suggestion: '抽公共函数' },
  { severity: 'low', kind: 'style', title: '命名不一致', suggestion: '统一命名' },
]
const STATUS = { available: true, totalFiles: 10, scanTs: '2026-12-07 10:00:00', high: 0, medium: 1, low: 1 }

/** 造一个写入器；fs 不传就是真的 node:fs。 */
function writer(root, { findings = FINDINGS, fs, status = STATUS } = {}) {
  return createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => status, allFindings: () => findings.map(f => ({ ...f })) },
    chains: () => ({}),
    log: quiet,
    fs,
  })
}

const INDEX = ['.coderef', 'report', 'plain', 'index.html']
const MD = ['.coderef', 'report', 'plain', 'index.md']

// ── 1. 幂等 ──

const idemRoot = mkdtempSync(join(tmpdir(), 'plain-idem-'))

check('同样的输入两次生成 → 字节完全一致（换了实例、换了进程也一样）', () => {
  const first = writer(idemRoot).regenerate()
  assert.equal(first.ok, true, first.reason ?? '')
  const before = readFileSync(join(idemRoot, ...INDEX), 'utf8')

  // 删掉再生成：绕过「已存在就跳过」的捷径，逼它真的重新渲染一遍。
  // 如果内容里掺了墙钟时间/随机数，这里必然对不上。
  rmSync(join(idemRoot, ...INDEX))
  rmSync(join(idemRoot, ...MD))
  const second = writer(idemRoot).regenerate()
  assert.equal(second.ok, true, second.reason ?? '')
  assert.equal(readFileSync(join(idemRoot, ...INDEX), 'utf8'), before)
  assert.equal(first.key, second.key, '指纹必须只由内容决定')
})

check('重渲染后 mtime 变了，但「页面是不是这份数据生成的」不看 mtime 也认得出', () => {
  const path = join(idemRoot, ...INDEX)
  const html = readFileSync(path, 'utf8')
  assert.match(html, /<!-- coderef-plain-report:[0-9a-f]{16} -->/)
})

check('跨进程识别：新实例看到同指纹就跳过，连 mtime 都不动', () => {
  const path = join(idemRoot, ...INDEX)
  const before = realFs.statSync(path).mtimeMs
  const result = writer(idemRoot).regenerate()
  assert.equal(result.ok, true)
  assert.equal(result.skipped, true, '数据没变就不该重写')
  assert.equal(realFs.statSync(path).mtimeMs, before, '跳过的意思是连字节都不动')
})

check('文件被删掉后，同一个实例的下一轮会补写（不能因为「内存说写过了」就跳过）', () => {
  const one = writer(idemRoot)
  assert.equal(one.regenerate().ok, true)
  rmSync(join(idemRoot, ...INDEX))
  const again = one.regenerate()
  assert.equal(again.ok, true, again.reason ?? '')
  assert.equal(again.skipped, undefined)
  assert.equal(existsSync(join(idemRoot, ...INDEX)), true)
})

check('数据变了就重写，而且新页面里是新结论', () => {
  const changed = [...FINDINGS, { severity: 'high', kind: 'bug', title: '空指针没判', suggestion: '先判空' }]
  const result = writer(idemRoot, {
    findings: changed,
    status: { ...STATUS, scanTs: '2026-12-07 11:30:00', high: 1 },
  }).regenerate()
  assert.equal(result.ok, true)
  assert.notEqual(result.skipped, true, '数据变了必须重写')
  assert.match(readFileSync(join(idemRoot, ...INDEX), 'utf8'), /空指针没判/)
})

rmSync(idemRoot, { recursive: true, force: true })

// ── 2. 失败不留半截 ──

/** 真的写文件，但可以让 index.html 的 rename 失败（模拟磁盘满/被占用）。 */
function fsWithFailingRename(shouldFail) {
  return {
    mkdirSync: realFs.mkdirSync,
    writeFileSync: realFs.writeFileSync,
    readFileSync: realFs.readFileSync,
    statSync: realFs.statSync,
    unlinkSync: realFs.unlinkSync,
    renameSync(from, to) {
      if (shouldFail() && String(to).endsWith('index.html')) throw new Error('模拟：磁盘满')
      return realFs.renameSync(from, to)
    },
  }
}

const failRoot = mkdtempSync(join(tmpdir(), 'plain-fail-'))
/** 目录下的 .tmp 残留（目录都没建就说明没写过，直接算干净）。 */
const leftoverTemps = root => {
  const dir = join(root, ...INDEX.slice(0, 3))
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.tmp'))
}

check('首次写入失败：不留下 index.html（没有「半截页面」可点开）', () => {
  let fail = true
  const result = writer(failRoot, { fs: fsWithFailingRename(() => fail) }).regenerate()
  assert.equal(result.ok, false)
  assert.match(result.reason, /写报告页失败/)
  assert.equal(existsSync(join(failRoot, ...INDEX)), false, '失败就不许出现 index.html')
  assert.deepEqual(leftoverTemps(failRoot), [], '临时文件必须清掉')
})

check('更新失败：旧页面原样保留，不被截断成半个文件', () => {
  // 先成功写一版（正常的 fs）
  const ok = writer(failRoot).regenerate()
  assert.equal(ok.ok, true, ok.reason ?? '')
  const before = readFileSync(join(failRoot, ...INDEX), 'utf8')

  // 再让 html 的 rename 失败，数据也换一份，逼它尝试重写
  const result = writer(failRoot, {
    findings: [...FINDINGS, { severity: 'high', title: '新问题', suggestion: '处理掉' }],
    status: { ...STATUS, scanTs: '2026-12-07 12:00:00', high: 1 },
    fs: fsWithFailingRename(() => true),
  }).regenerate()
  assert.equal(result.ok, false)
  assert.equal(readFileSync(join(failRoot, ...INDEX), 'utf8'), before, '旧页面必须完整保留')
  assert.deepEqual(leftoverTemps(failRoot), [])
})

check('失败不记指纹：下一轮修好后还能补写（不会因为一次失败就永远停更）', () => {
  const result = writer(failRoot, {
    findings: [...FINDINGS, { severity: 'high', title: '新问题', suggestion: '处理掉' }],
    status: { ...STATUS, scanTs: '2026-12-07 12:00:00', high: 1 },
  }).regenerate()
  assert.equal(result.ok, true, result.reason ?? '')
  assert.equal(result.skipped, undefined, '上一轮失败过，这一轮必须真的写')
  assert.match(readFileSync(join(failRoot, ...INDEX), 'utf8'), /新问题/)
})

rmSync(failRoot, { recursive: true, force: true })

// ── 3. 过期判据 ──

const judgeRoot = mkdtempSync(join(tmpdir(), 'plain-judge-'))
const pagePath = join(judgeRoot, ...INDEX)

check('文件不存在：exists=false，且说明「报告还没生成」', () => {
  const state = describePlainReport(judgeRoot)
  assert.equal(state.exists, false)
  assert.match(state.reason, /还没生成/)
})

check('页面比数据旧（超 1 秒容差）→ 判过期', () => {
  const dataAt = Date.now() - 60_000
  realFs.mkdirSync(join(judgeRoot, ...INDEX.slice(0, 3)), { recursive: true })
  writeFileSync(pagePath, '<html><body>x</body></html>', 'utf8')
  utimesSync(pagePath, new Date(dataAt - 5000), new Date(dataAt - 5000))
  const state = describePlainReport(judgeRoot, { dataMtimeMs: dataAt })
  assert.equal(state.exists, true)
  assert.equal(state.stale, true)
  assert.match(state.reason, /可能已过期/)
})

check('页面与数据同轮生成（1 秒容差内）→ 不算过期', () => {
  const dataAt = Date.now() - 60_000
  utimesSync(pagePath, new Date(dataAt + 500), new Date(dataAt + 500))
  const state = describePlainReport(judgeRoot, { dataMtimeMs: dataAt })
  assert.equal(state.stale, false, '同轮生成不能被误判成过期')
})

check('不知道数据时间时不敢判过期（不臆造结论）', () => {
  assert.equal(describePlainReport(judgeRoot).stale, false)
})

rmSync(judgeRoot, { recursive: true, force: true })

// ── 4. 链接：不存在不给死链，旧了要标 ──

const PROBE_ROOT = join(tmpdir(), 'coderef-plain-probe')
const AUDIT_PATH = join(PROBE_ROOT, '.coderef', 'audit_findings_x.json')
const PROBE_PAGE = join(PROBE_ROOT, ...INDEX)

/** 只回答「审计产物的 mtime」和「报告页的 mtime」，其余一律 ENOENT。 */
function probeFs({ auditMtimeMs, page = null }) {
  return {
    readdirSync: () => ['audit_findings_x.json'],
    statSync(path) {
      if (path === AUDIT_PATH) return { mtimeMs: auditMtimeMs }
      if (path === PROBE_PAGE && page !== null) return { mtimeMs: page.mtimeMs, size: page.size ?? 4096 }
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
    },
    readFileSync: () => JSON.stringify({
      scan_ts: new Date(Date.now() - 3600_000).toISOString().slice(0, 19).replace('T', ' '),
      total_files: 12,
      findings: [{ severity: 'high', tier: 'high', title: '空指针没判' }],
    }),
  }
}

check('报告页不存在：htmlPath 为空串（不给死链），摘要说「还没生成」', () => {
  const p = createReportProbe({
    projectRoot: () => PROBE_ROOT,
    fs: probeFs({ auditMtimeMs: Date.now() - 60_000 }),
    log: quiet,
  })
  const line = p.refresh()
  assert.equal(p.status().htmlPath, '', '不存在就不能给路径')
  assert.match(line, /报告页还没生成/)
})

check('报告页存在且是这批数据生成的：给路径，摘要不啰嗦', () => {
  const auditAt = Date.now() - 60_000
  const p = createReportProbe({
    projectRoot: () => PROBE_ROOT,
    fs: probeFs({ auditMtimeMs: auditAt, page: { mtimeMs: auditAt + 2000 } }),
    log: quiet,
  })
  const line = p.refresh()
  assert.equal(p.status().htmlPath, PROBE_PAGE)
  assert.doesNotMatch(line, /还没生成|可能已过期/)
})

check('报告页比数据旧：仍给路径，但摘要必须标「可能已过期」', () => {
  const auditAt = Date.now() - 60_000
  const p = createReportProbe({
    projectRoot: () => PROBE_ROOT,
    fs: probeFs({ auditMtimeMs: auditAt, page: { mtimeMs: auditAt - 30_000 } }),
    log: quiet,
  })
  const line = p.refresh()
  assert.equal(p.status().htmlPath, PROBE_PAGE, '文件在就得给，标过期不等于藏起来')
  assert.match(line, /报告页可能已过期/)
})

check('0 字节的报告页等同于没有（写了但没写成）', () => {
  const p = createReportProbe({
    projectRoot: () => PROBE_ROOT,
    fs: probeFs({ auditMtimeMs: Date.now() - 60_000, page: { mtimeMs: Date.now(), size: 0 } }),
    log: quiet,
  })
  assert.equal(p.refresh().includes('报告页还没生成'), true)
  assert.equal(p.status().htmlPath, '')
})

// ── 架构汇报的数据注入（健康分） ──
//
// 这一组的存在理由：assemble 的 health 默认 {}、dimensions 默认 []，
// 调用方原来两个都没传，于是页面永远写「这次没有拿到可用的健康分」。
// 那是「没人给它数据」，不是「数据缺失」——这两件事在页面上长得一模一样，
// 所以必须用测试把「给了数据就该出现」钉住。

check('给了健康分，页面就要写出来（不能还是「没拿到」）', () => {
  const root = mkdtempSync(join(tmpdir(), 'plain-health-'))
  const w = createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => STATUS, allFindings: () => FINDINGS.map(f => ({ ...f })) },
    chains: () => ({}),
    archData: () => ({ health: { ok: true, audit_ran: true, score: 64, score_label: '有偏高风险' } }),
    log: quiet,
  })
  const made = w.regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  const html = readFileSync(join(root, ...INDEX), 'utf8')
  assert.ok(html.includes('64'), '页面里应出现实际分数 64')
  assert.equal(html.includes('没有拿到可用的健康分'), false, '给了分数却仍说「没拿到」')
})

check('没给健康分时仍如实说「没拿到」——不编分数', () => {
  const root = mkdtempSync(join(tmpdir(), 'plain-noh-'))
  const w = createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => STATUS, allFindings: () => FINDINGS.map(f => ({ ...f })) },
    chains: () => ({}),
    log: quiet,
  })
  const made = w.regenerate()
  assert.equal(made.ok, true, made.reason ?? '')
  const html = readFileSync(join(root, ...INDEX), 'utf8')
  assert.ok(
    html.includes('没有拿到可用的健康分') || html.includes('没拿到'),
    '没有数据时必须如实说没拿到，不能装作有结论',
  )
})

check('health 变了要重写页面（不能因为「内容没变」永远停在旧页）', () => {
  const root = mkdtempSync(join(tmpdir(), 'plain-hchange-'))
  let score = 64
  const w = createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => STATUS, allFindings: () => FINDINGS.map(f => ({ ...f })) },
    chains: () => ({}),
    archData: () => ({ health: { ok: true, audit_ran: true, score, score_label: 'x' } }),
    log: quiet,
  })
  const first = w.regenerate()
  assert.equal(first.ok, true)
  const htmlBefore = readFileSync(join(root, ...INDEX), 'utf8')

  score = 80
  const second = w.regenerate()
  assert.equal(second.ok, true)
  assert.notEqual(second.skipped, true, '分数变了却跳过了重写')
  const htmlAfter = readFileSync(join(root, ...INDEX), 'utf8')
  assert.notEqual(htmlBefore, htmlAfter, '页面内容应随分数变化')
})

console.log(`\n  ${passed} checks passed`)
