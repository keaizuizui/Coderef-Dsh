/** 四态报告探针按「当前会话工作区」解析 .coderef/：换工作区能读到该工作区的产物，空时给可操作提示。 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createReportProbe } from '../src/resident/report-probe.js'

const base = mkdtempSync(join(tmpdir(), 'coderef-session-root-'))
process.on('exit', () => rmSync(base, { recursive: true, force: true }))
const configRoot = join(base, 'config-root')
const sessionRoot = join(base, 'session-root')
const emptyRoot = join(base, 'empty-root')
mkdirSync(join(configRoot, '.coderef'), { recursive: true })
mkdirSync(join(sessionRoot, '.coderef'), { recursive: true })
mkdirSync(emptyRoot, { recursive: true })

function writeAudit(root, totalFiles, highCount, ts) {
  const findings = []
  for (let i = 0; i < highCount; i += 1) findings.push({ severity: 'critical', tier: 'high', title: `h${i}` })
  findings.push({ severity: 'low', tier: 'low', title: 'l0' })
  writeFileSync(join(root, '.coderef', 'audit_findings_test.json'), JSON.stringify({
    version: 1,
    scan_ts: ts,
    kg_built_at: ts,
    total_files: totalFiles,
    total_lines: 100,
    scope_text: `分析 ${totalFiles} 个代码文件`,
    findings,
  }), 'utf8')
}
const now = new Date(Date.now() - 3600_000)
const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
writeAudit(configRoot, 103, 4, ts)
writeAudit(sessionRoot, 201, 37, ts)

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

const p = createReportProbe({
  projectRoot: configRoot,
  sessionRoot: sessionId => (sessionId === 's-empty' ? { root: emptyRoot, source: 'session' } : { root: sessionRoot, source: 'session' }),
  log: { warn() {}, debug() {} },
})

check('带会话 id → 读会话工作区的产物（201 文件 / 高危 37）', () => {
  const line = p.refresh('s-1')
  assert.match(line, /审计 201 文件/)
  assert.equal(p.status().totalFiles, 201)
})

check('不带会话 id → 仍读配置根（103 文件）', () => {
  const line = p.refresh()
  assert.match(line, /审计 103 文件/)
  assert.equal(p.status().totalFiles, 103)
})

check('会话工作区没有 .coderef → 提示在子项目时用 projectRoot 指定', () => {
  const line = p.refresh('s-empty')
  assert.match(line, /尚无审计产物/)
  assert.match(line, /projectRoot/)
})

check('status 形状仍为约定的 11 个字段', () => {
  p.refresh('s-1')
  assert.deepEqual(Object.keys(p.status()).sort(), [
    'available', 'fresh', 'high', 'htmlPath', 'low', 'medium', 'path', 'reason', 'scanTs', 'top', 'totalFiles',
  ])
})

console.log(`\n${passed} checks passed`)
