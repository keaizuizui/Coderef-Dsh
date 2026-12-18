/**
 * coderef_audit 的默认聚合摘要与明细分页。
 *
 * 自审暴露的问题：1,205 条 / 970K findings 被模型整包读，或落盘后用 bash 解析。
 * 这里锁住三条：默认不返回报告正文、按级别/规则有计数、明细能按页读且不重扫。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import { auditToolSpec } from '../src/tools/declarations/audit.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'coderef-audit-page-'))
const reportDir = join(root, '.coderef', 'report')
mkdirSync(reportDir, { recursive: true })
const reportPath = join(reportDir, 'coderef_audit_abcdef12_20261217_101010.md')
writeFileSync(reportPath, '# 报告正文\nFULL REPORT SHOULD NOT LEAK\n', 'utf8')
const findingsPath = join(root, '.coderef', 'audit_findings_abcdef12.json')
const findings = [
  { severity: 'blocker', title: '[AGENT-SEC-SECRET] 密钥明文落盘', detail: 'blocker detail', suggestion: 's1', file_path: 'core/a.py', line: 10 },
  { severity: 'critical', title: '[IRON-SEC-02] SQL 注入', detail: 'critical detail', suggestion: 's2', file_path: 'core/b.py', line: 20 },
  { severity: 'high', title: '[PITFALL-01] 空异常处理', detail: 'high detail', suggestion: 's3', file_path: 'core/c.py', line: 30 },
  { severity: 'medium', title: '过长函数', detail: 'medium detail', suggestion: 's4', file_path: 'core/d.py', line: 40 },
]
writeFileSync(findingsPath, JSON.stringify({ findings }), 'utf8')

const calls = []
const backend = {
  call: async (name, args) => {
    calls.push({ name, args })
    return {
      status: 'completed',
      report: '# 报告正文\nFULL REPORT SHOULD NOT LEAK\n',
      report_path: reportPath,
      summary: { total_files: 9, total_lines: 100, findings: 4, high: 3, medium: 1, low: 0 },
    }
  },
}

const { definition, call } = createKernelTool(auditToolSpec({ backend, projectRoot: root }))

try {
  console.log('\n# default summary')
  await check('默认返回聚合摘要，不夹带报告正文', async () => {
    const value = await definition.execute({}, {})
    assert.match(value.report, /共 4 条发现/)
    // 首行直接给出可行动 / 已知误报拆分（本例无登记误报 → 4 + 0）。
    assert.match(value.report, /共 4 条发现（可行动 4 \+ 已知误报 0）。/)
    assert.match(value.report, /按严重级别/)
    assert.match(value.report, /blocker 1 · critical 1 · high 1 · medium 1/)
    assert.match(value.report, /按检测器 tier/)
    assert.match(value.report, /tier 是检测器聚合分级/)
    assert.match(value.report, new RegExp(`明细：${findingsPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.match(value.report, /detail.*findings/)
    assert.doesNotMatch(value.report, /FULL REPORT SHOULD NOT LEAK/)
  })
  await check('默认审计仍然同步、一次调用', () => {
    assert.equal(calls.at(-1).args.background, false)
    assert.equal(calls.at(-1).args.strategy, 'auto')
  })

  console.log('\n# detail pagination')
  await check('按 severity 过滤并分页，只给本页条数', async () => {
    const value = await definition.execute({ detail: 'findings', severity: 'blocker', page_size: 1 }, {})
    assert.match(value.report, /命中 1 \/ 4 条/)
    assert.match(value.report, /第 1\/1 页/)
    assert.match(value.report, /AGENT-SEC-SECRET/)
    assert.match(value.report, /core\/a\.py:10/)
    assert.doesNotMatch(value.report, /IRON-SEC-02/)
  })
  await check('按 rule 包含匹配过滤', async () => {
    const value = await definition.execute({ detail: 'findings', rule: 'IRON-SEC' }, {})
    assert.match(value.report, /命中 1 \/ 4 条/)
    assert.match(value.report, /IRON-SEC-02/)
    assert.doesNotMatch(value.report, /AGENT-SEC-SECRET/)
  })
  await check('第二页给出剩余条目与下一页提示', async () => {
    const value = await definition.execute({ detail: 'findings', page: 2, page_size: 2 }, {})
    assert.match(value.report, /第 2\/2 页/)
    assert.match(value.report, /PITFALL-01/)
    assert.match(value.report, /过长函数/)
    assert.doesNotMatch(value.report, /AGENT-SEC-SECRET/)
    assert.doesNotMatch(value.report, /下一页/)
  })
  await check('分页越界不静默 clamp：明确提示「请求第 N 页，共 M 页」', async () => {
    const value = await definition.execute({ detail: 'findings', page: 99, page_size: 2 }, {})
    assert.match(value.report, /请求第 99 页，共 2 页/)
    assert.match(value.report, /已按第 2 页返回/)
    assert.match(value.report, /PITFALL-01/, '仍返回最后一页内容')
  })
  await check('明细页头打印文件路径与 mtime', async () => {
    const value = await definition.execute({ detail: 'findings', page_size: 2 }, {})
    assert.match(value.report, /明细文件：/)
    assert.match(value.report, new RegExp(findingsPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(value.report, /写入时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  })
  await check('翻明细用 no_change 复用产物，不重扫', () => {
    const last = calls.at(-1)
    assert.equal(last.args.strategy, 'no_change')
    assert.equal(last.args.background, false)
  })

  console.log('\n# spilled response')
  await check('返回体被协议层 spill 时先读回摘要，不再满屏 “?”', async () => {
    const spillPath = join(root, 'mcp_out', 'result_spill.json')
    mkdirSync(join(root, 'mcp_out'), { recursive: true })
    writeFileSync(spillPath, JSON.stringify({
      status: 'completed',
      tool: 'coderef_audit',
      report: '# 报告正文\nFULL REPORT SHOULD NOT LEAK\n',
      report_path: reportPath,
      summary: { total_files: 376, total_lines: 143392, findings: 4, high: 67, medium: 209, low: 928 },
    }), 'utf8')
    const spillBackend = {
      call: async () => ({ note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。', file_path: spillPath, chars: 65723 }),
    }
    const tool = createKernelTool(auditToolSpec({ backend: spillBackend, projectRoot: root })).definition
    const value = await tool.execute({}, {})
    assert.match(value.report, /审计完成：376 个文件 \/ 143392 行/)
    assert.match(value.report, /按检测器 tier.*high 67 · medium 209 · low 928/)
    assert.match(value.report, /内核返回体整体落盘/)
    assert.match(value.report, new RegExp(`报告：${reportPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.doesNotMatch(value.report, /FULL REPORT SHOULD NOT LEAK/)
  })

  console.log('\n# no findings file')
  await check('没有明细文件时默认摘要仍可用，并明确说找不到', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'coderef-audit-bare-'))
    const bareReport = join(bare, '.coderef', 'report')
    mkdirSync(bareReport, { recursive: true })
    const barePath = join(bareReport, 'coderef_audit_ffffffff_20261217_101010.md')
    writeFileSync(barePath, '# report\n', 'utf8')
    const bareBackend = {
      call: async () => ({ status: 'completed', report: '# report\n', report_path: barePath, summary: { findings: 0 } }),
    }
    const spec = auditToolSpec({ backend: bareBackend, projectRoot: bare })
    const tool = createKernelTool(spec).definition
    const value = await tool.execute({}, {})
    assert.match(value.report, /本次审计没有定位到明细文件/)
    const detail = await tool.execute({ detail: 'findings' }, {})
    assert.match(detail.report, /本次审计没有定位到明细文件/)
    rmSync(bare, { recursive: true, force: true })
  })

  console.log('\n# findings fallback must prove it belongs to this audit')
  await check('hash 对不上时：旧 mtime 的回退候选被拒，理由写明时间', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderef-audit-stale-'))
    try {
      const report = join(dir, '.coderef', 'report')
      mkdirSync(report, { recursive: true })
      const reportPath = join(report, 'coderef_audit_deadbeef_20261217_101010.md')
      writeFileSync(reportPath, '# report\n', 'utf8')
      const stale = join(dir, '.coderef', 'audit_findings_0ld0ld0ld0ld.json')
      writeFileSync(stale, JSON.stringify({ findings: [{ severity: 'high', title: 'STALE_FINDING_MARKER', file_path: 'a.js' }] }), 'utf8')
      // 把 mtime 推到很久以前，模拟「别的项目/上一轮留下的明细」。
      const old = new Date('2026-01-01T00:00:00Z')
      utimesSync(stale, old, old)
      const backend = {
        call: async () => ({
          status: 'completed',
          report: '# report\n',
          report_path: reportPath,
          summary: { findings: 1 },
          evidence: { scan_ts: '2026-12-17 10:10:10' },
        }),
      }
      const tool = createKernelTool(auditToolSpec({ backend, projectRoot: dir })).definition
      const value = await tool.execute({ detail: 'findings' }, {})
      assert.match(value.report, /本次审计没有定位到明细文件/)
      assert.match(value.report, /早于本次扫描时间/)
      assert.doesNotMatch(value.report, /STALE_FINDING_MARKER/, '不能拿旧明细当本次结果')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('hash 对不上但 mtime ≥ 本次扫描时间：回退可用，并标明是回退候选', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderef-audit-fresh-'))
    try {
      const report = join(dir, '.coderef', 'report')
      mkdirSync(report, { recursive: true })
      const reportPath = join(report, 'coderef_audit_deadbeef_20261217_101010.md')
      writeFileSync(reportPath, '# report\n', 'utf8')
      const fresh = join(dir, '.coderef', 'audit_findings_freshfresfre.json')
      writeFileSync(fresh, JSON.stringify({ findings: [{ severity: 'blocker', title: '新产物', file_path: 'b.js' }] }), 'utf8')
      // scan_ts 取「文件 mtime 前 60 秒」的本地时间：无论机器钟是哪天，都能证明
      // 「明细写于本次扫描之后」，不依赖测试运行日期。
      const scanTs = new Date(statSync(fresh).mtimeMs - 60_000)
      const pad = n => String(n).padStart(2, '0')
      const scanText = `${scanTs.getFullYear()}-${pad(scanTs.getMonth() + 1)}-${pad(scanTs.getDate())} `
        + `${pad(scanTs.getHours())}:${pad(scanTs.getMinutes())}:${pad(scanTs.getSeconds())}`
      const backend = {
        call: async () => ({
          status: 'completed',
          report: '# report\n',
          report_path: reportPath,
          summary: { findings: 1 },
          evidence: { scan_ts: scanText },
        }),
      }
      const tool = createKernelTool(auditToolSpec({ backend, projectRoot: dir })).definition
      const value = await tool.execute({ detail: 'findings' }, {})
      assert.match(value.report, /命中 1 \/ 1 条/)
      assert.match(value.report, /新产物/)
      assert.match(value.report, /回退候选/)
      assert.match(value.report, /blocker/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
