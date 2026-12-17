/**
 * 人话报告数据源单测：全部用注入的 mock fs，不依赖真实产物、不碰内核。
 *
 * 重点不是「能读文件」，而是「不撒谎」：
 * 没产物说尚无，读不懂说不可读，空壳与过期都不许伪装成健康。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { createReportProbe } from '../src/resident/report-probe.js'

const ROOT = '/proj'
const DIR = join(ROOT, '.coderef')
const DEFAULT_NAME = 'audit_findings_a.json'
let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function pad(n) {
  return String(n).padStart(2, '0')
}
function clock(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
const freshTs = () => clock(Date.now() - 3600_000)
const staleTs = () => clock(Date.now() - 25 * 3600_000)

/** 与真实产物同形：severity 是英文枚举，tier 是内核计数首选字段。 */
function payload(overrides = {}) {
  const findings = []
  for (let i = 0; i < 4; i += 1) findings.push({ severity: 'critical', tier: 'high', title: `h${i}` })
  for (let i = 0; i < 15; i += 1) findings.push({ severity: 'medium', tier: 'medium', title: `m${i}` })
  findings.push({ severity: 'low', tier: 'low', title: 'l0' })
  return {
    version: 1,
    scan_ts: freshTs(),
    kg_built_at: freshTs(),
    total_files: 103,
    total_lines: 20188,
    scope_text: '分析 103 个代码文件',
    findings,
    ...overrides,
  }
}

/**
 * @param {Array<{name?: string, data?: any, raw?: string, mtimeMs?: number}>} files
 * @param {{ dirMissing?: boolean, dirError?: Error, readError?: Error }} [opts]
 */
function mockFs(files = [], opts = {}) {
  const calls = []
  const byPath = new Map()
  for (const file of files) {
    const name = file.name ?? DEFAULT_NAME
    byPath.set(join(DIR, name), file)
  }
  return {
    calls,
    readdirSync(dir) {
      calls.push({ op: 'readdir', dir })
      if (opts.dirError) throw opts.dirError
      if (opts.dirMissing || dir !== DIR) throw Object.assign(new Error('no such dir'), { code: 'ENOENT' })
      return [...byPath.keys()].map(path => path.split(/[\\/]/).pop())
    },
    statSync(path) {
      calls.push({ op: 'stat', path })
      const file = byPath.get(path)
      if (!file) throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
      return { mtimeMs: file.mtimeMs ?? 1000 }
    },
    readFileSync(path, encoding) {
      calls.push({ op: 'readFile', path, encoding })
      if (opts.readError) throw opts.readError
      const file = byPath.get(path)
      if (!file) throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
      if (file.raw !== undefined) return file.raw
      return JSON.stringify(file.data ?? payload())
    },
    // 探针只读：一旦被调用就暴露（也让任何写入路径当场失败）。
    writeFileSync() {
      calls.push({ op: 'writeFile' })
      throw new Error('report-probe must not write')
    },
  }
}

function probe(fs, root = ROOT) {
  return createReportProbe({ projectRoot: root, fs, log: { warn() {}, debug() {} } })
}

check('无产物：summary 标「尚无」，status.available=false', () => {
  const p = probe(mockFs([]))
  const line = p.refresh()
  assert.match(line, /尚无审计产物/)
  assert.equal(p.status().available, false)
})

check('正常产物：人数来自真实内容（103 文件 / 高危 4 / 中危 15 / 低危 1）', () => {
  const p = probe(mockFs([{ data: payload() }]))
  p.refresh()
  const s = p.status()
  assert.equal(s.available, true)
  assert.equal(s.totalFiles, 103)
  assert.equal(s.high, 4)
  assert.equal(s.medium, 15)
  assert.equal(s.low, 1)
  assert.match(p.summary(), /报告：审计 103 文件，高危 4 \/ 中危 15/)
})

check('已知误报（AGENT-SEC-36）不计入高危汇总', () => {
  const data = payload({
    findings: [
      { severity: 'critical', tier: 'high', title: 'h0' },
      { severity: 'blocker', tier: 'high', title: '[AGENT-SEC-36] 命令注入（Node）' },
      { severity: 'medium', tier: 'medium', title: 'm0' },
    ],
  })
  const p = probe(mockFs([{ data }]))
  p.refresh()
  const s = p.status()
  assert.equal(s.high, 1, 'blocker 级已知误报不能再算高危')
  assert.equal(s.medium, 1)
  assert.match(p.summary(), /高危 1/)
})

check('非已知误报的 blocker 仍按高危计数', () => {
  const data = payload({
    findings: [
      { severity: 'critical', tier: 'high', title: 'h0' },
      { severity: 'blocker', tier: 'high', title: '[X-SEC-99] 真问题' },
    ],
  })
  const p = probe(mockFs([{ data }]))
  p.refresh()
  assert.equal(p.status().high, 2, '未知规则不能被当误报吞掉')
})

check('findings 非数组：available=false 且 reason 写明发现列表', () => {
  const p = probe(mockFs([{ data: payload({ findings: { 0: {} } }) }]))
  p.refresh()
  assert.equal(p.status().available, false)
  assert.match(p.status().reason, /发现列表/)
  assert.match(p.summary(), /无法判断/)
  assert.doesNotMatch(p.summary(), /无问题/)
})

check('total_files=0：available=false，不返回假健康', () => {
  const p = probe(mockFs([{ data: payload({ total_files: 0 }) }]))
  p.refresh()
  assert.equal(p.status().available, false)
  assert.match(p.status().reason, /文件数不可信/)
  assert.doesNotMatch(p.summary(), /无问题/)
})

check('scan_ts 超过 24 小时：summary 带「可能过期」，fresh=false', () => {
  const p = probe(mockFs([{ data: payload({ scan_ts: staleTs() }) }]))
  p.refresh()
  assert.match(p.summary(), /可能过期/)
  assert.equal(p.status().fresh, false)
})

check('scan_ts 新鲜：summary 不带「可能过期」，fresh=true', () => {
  const p = probe(mockFs([{ data: payload({ scan_ts: freshTs() }) }]))
  p.refresh()
  assert.doesNotMatch(p.summary(), /可能过期/)
  assert.equal(p.status().fresh, true)
  assert.match(p.summary(), /（数据 \d{2}:\d{2}）/)
})

check('解析失败：不抛，文案含「不可读」，status 不可用', () => {
  const p = probe(mockFs([{ raw: '{ 这不是 JSON' }]))
  assert.doesNotThrow(() => p.refresh())
  assert.match(p.summary(), /不可读/)
  assert.equal(p.status().available, false)
})

check('projectRoot 传函数也能读', () => {
  const fs = mockFs([{ data: payload({ total_files: 7 }) }])
  const p = createReportProbe({ projectRoot: () => ROOT, fs })
  p.refresh()
  assert.equal(p.status().available, true)
  assert.equal(p.status().totalFiles, 7)
  assert.match(p.summary(), /审计 7 文件/)
})

check('status 不臆造数字：无产物时计数为 null 而不是 0', () => {
  const p = probe(mockFs([]))
  p.refresh()
  const s = p.status()
  assert.equal(s.totalFiles, null)
  assert.equal(s.high, null)
  assert.equal(s.medium, null)
  assert.equal(s.low, null)
  assert.equal(s.scanTs, '')
})

check('声称高危但发现列表空：available=false', () => {
  const p = probe(mockFs([{ data: payload({ findings: [], high: 3 }) }]))
  p.refresh()
  assert.equal(p.status().available, false)
  assert.match(p.status().reason, /声称有高危但发现列表为空/)
})

check('mtime 最新一份胜出，不被旧产物带偏', () => {
  const withHigh = (files, n) => payload({
    total_files: files,
    findings: Array.from({ length: n }, (_, i) => ({ severity: 'critical', tier: 'high', title: `h${i}` })),
  })
  const fs = mockFs([
    { name: 'audit_findings_old.json', mtimeMs: 100, data: withHigh(1, 9) },
    { name: 'audit_findings_new.json', mtimeMs: 900, data: withHigh(88, 2) },
  ])
  const p = probe(fs)
  p.refresh()
  assert.equal(p.status().totalFiles, 88)
  assert.equal(p.status().high, 2)
  assert.match(p.status().path, /audit_findings_new\.json$/)
})

check('只读：不产生任何写调用', () => {
  const fs = mockFs([{ data: payload() }])
  const p = probe(fs)
  p.refresh()
  p.summary()
  p.status()
  assert.equal(fs.calls.some(call => call.op === 'writeFile'), false)
  assert.deepEqual([...new Set(fs.calls.map(call => call.op))].sort(), ['readFile', 'readdir', 'stat'])
})

check('summary 不泄漏技术字段名，也不写「无问题」', () => {
  const p = probe(mockFs([{ data: payload() }]))
  const line = p.refresh()
  assert.doesNotMatch(line, /findings|scan_ts|total_files|severity|tier/)
  assert.doesNotMatch(line, /无问题|满分|良好/)
})

check('目录读取抛非 ENOENT 错误：不抛，按不可读降级', () => {
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  const p = probe(mockFs([], { dirError: error }))
  assert.doesNotThrow(() => p.refresh())
  assert.match(p.summary(), /不可读/)
  assert.equal(p.status().available, false)
})

check('读文件抛错：不抛，按不可读降级', () => {
  const p = probe(mockFs([{ data: payload() }], { readError: new Error('disk gone') }))
  assert.doesNotThrow(() => p.refresh())
  assert.match(p.summary(), /不可读/)
})

check('status 形状严格为约定的 9 个字段', () => {
  const p = probe(mockFs([{ data: payload() }]))
  p.refresh()
  assert.deepEqual(Object.keys(p.status()).sort(), [
    'available', 'fresh', 'high', 'htmlPath', 'low', 'medium', 'path', 'reason', 'scanTs', 'top', 'totalFiles',
  ])
})

console.log(`\n  ${passed} checks passed`)
