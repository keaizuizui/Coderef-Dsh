/**
 * 已知误报的四个出口必须同源：人话报告、常驻巡检、模型侧 audit、项目 fp-store。
 *
 * 重点不是「能标注」，而是：
 *   - 原始条目一条不删，只加 `known_false_positive` 标记；
 *   - 没有命中时报告一个字节都不改（否则正常审计的 text === report 契约会破）；
 *   - 种子表只是兜底，运行时以项目 `.coderef/dsh/false-positives.json` 为准；
 *   - 登记读不出来要明说，不能悄悄按「没有误报」处理。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FP_LABELS,
  KNOWN_FALSE_POSITIVES,
  annotateKnownFalsePositives,
  isKnownFalsePositiveRule,
  ruleIdOfTitle,
} from '../src/report/known-false-positives.js'
import { fingerprintOf } from '../src/report/fp-store.js'
import { KNOWN_FALSE_POSITIVES as TECH_TABLE, classifyFindings } from '../src/report/tech-plain.js'
import { shape } from '../src/tools/declarations/audit.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 共享清单')

check('种子表冻结，且 tech-plain 用的是同一份对象', () => {
  assert.ok(Object.isFrozen(KNOWN_FALSE_POSITIVES))
  // 不再断言「恰好两条硬编码常量」：运行时真源是项目 fp-store，种子只作兜底。
  assert.ok(Object.keys(KNOWN_FALSE_POSITIVES).length > 0, '种子表不该为空')
  assert.equal(TECH_TABLE, KNOWN_FALSE_POSITIVES)
  assert.equal(FP_LABELS['IRON-SEC-01'], '硬编码凭据')
  assert.equal(isKnownFalsePositiveRule('AGENT-SEC-36'), false, 'AGENT-SEC-36 已随内核按调用形态区分而移除整条豁免')
})

check('规则 ID 只从行首方括号里取，不做模糊匹配', () => {
  assert.equal(ruleIdOfTitle('[IRON-SEC-01] 硬编码凭据'), 'IRON-SEC-01')
  assert.equal(ruleIdOfTitle('说明里提到 [IRON-SEC-01]'), '')
  assert.equal(ruleIdOfTitle('[MAT-CI-01] CI'), 'MAT-CI-01')
  assert.equal(isKnownFalsePositiveRule('iron-sec-01'), false)
})

console.log('\n# 项目 fp-store（运行时真源）')

/** 造一个临时项目根，写入指定的 fp-store 条目。 */
function withStore(entries, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-store-audit-'))
  const storeDir = join(dir, '.coderef', 'dsh')
  mkdirSync(storeDir, { recursive: true })
  const store = {
    version: 1,
    entries: entries.map((entry, index) => ({
      id: `fp-test-${index}`,
      kind: 'rule',
      rule_id: '',
      fingerprint: '',
      file: '',
      line_hint: 0,
      reason: '这是一条用于测试的误报登记，理由足够长',
      source: 'human',
      evidence: '',
      created_by: 'test',
      created_at: '2026-12-17T00:00:00.000Z',
      expires_at: '2099-01-01T00:00:00.000Z',
      status: 'active',
      ...entry,
    })),
  }
  writeFileSync(join(storeDir, 'false-positives.json'), JSON.stringify(store), 'utf8')
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

check('规则级条目：项目登记也能就地标注（不再只认种子）', () => {
  withStore([{ kind: 'rule', rule_id: 'STORE-SEC-77', reason: '本项目实测该判据不成立，属于误报' }], (root) => {
    const text = shape({ status: 'completed', report: '|x|security|high|a.js:1|[STORE-SEC-77] 真风险？|' }, {}, root)
    assert.match(text, /\[STORE-SEC-77\]（known_false_positive）/)
    assert.match(text, /本项目实测该判据不成立/)
    assert.match(text, /真风险？/) // 原文一个字都没删
  })
})

check('occurrence 条目不能凭正文里的规则 ID 整条标注（宁可不抑制）', () => {
  withStore([{
    kind: 'occurrence',
    rule_id: 'STORE-SEC-77',
    fingerprint: fingerprintOf({ ruleId: 'STORE-SEC-77', relPath: 'a.js', snippet: 'eval(x)' }),
    file: 'a.js',
    line_hint: 1,
    reason: '只有这一处是指纹相同的误报，同规则别处不算',
  }], (root) => {
    const text = shape({ status: 'completed', report: '|x|security|high|a.js:1|[STORE-SEC-77] 真风险？|' }, {}, root)
    assert.equal(text, '|x|security|high|a.js:1|[STORE-SEC-77] 真风险？|')
  })
})

check('登记文件损坏：明说读不回来，且原文照旧', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-store-broken-'))
  const storeDir = join(dir, '.coderef', 'dsh')
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(join(storeDir, 'false-positives.json'), '{ 这不是 JSON', 'utf8')
  try {
    const text = shape({ status: 'completed', report: '|x|security|high|a.js:1|[STORE-SEC-77] 真风险？|' }, {}, dir)
    assert.match(text, /误报登记读不回来/)
    assert.match(text, /没有应用任何误报过滤/)
    assert.match(text, /真风险？/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('\n# 报告标注')

const report = [
  '## HIGH',
  '|gov|security|critical|src/a.js:1|[IRON-SEC-01] 硬编码凭据|',
  '|agent|tool_misuse|blocker|src/b.js:2|[AGENT-SEC-36] 命令注入（Node）|',
  '|matu|cicd|medium||[MAT-CI-01] CI/CD 流水线 - fail|',
].join('\n')

check('命中项就地标注 known_false_positive，原始标题仍在', () => {
  const { text, marks } = annotateKnownFalsePositives(report)
  assert.match(text, /\[IRON-SEC-01\]（known_false_positive） 硬编码凭据/)
  assert.doesNotMatch(text, /\[AGENT-SEC-36\]（known_false_positive）/)
  assert.match(text, /\[MAT-CI-01\] CI\/CD 流水线 - fail/)
  assert.doesNotMatch(text, /\[MAT-CI-01\]（known_false_positive）/)
  assert.deepEqual(marks.map(m => [m.rule_id, m.count]), [['IRON-SEC-01', 1]])
})

check('末尾规则清单带 ID、短标签与原因', () => {
  const { text } = annotateKnownFalsePositives(report)
  assert.match(text, /## 已知误报标记（known_false_positive）/)
  assert.match(text, /`IRON-SEC-01`（硬编码凭据）× 1/)
  assert.doesNotMatch(text, /`AGENT-SEC-36`（命令注入）/) // 原文保留但不再列入误报清单
  assert.match(text, /不要把它们当成必须修复项/)
})

check('没有命中时原样返回（不加空章节）', () => {
  const clean = '## HIGH\n|matu|cicd|medium||[MAT-CI-01] CI|'
  const { text, marks } = annotateKnownFalsePositives(clean)
  assert.equal(text, clean)
  assert.deepEqual(marks, [])
})

check('同一行重复出现同一规则只标一次、只计一次', () => {
  const line = '|x|[IRON-SEC-01] 凭据 [IRON-SEC-01] 又是凭据|'
  const { text, marks } = annotateKnownFalsePositives(line)
  assert.equal((text.match(/\]（known_false_positive）/g) || []).length, 1)
  assert.deepEqual(marks.map(m => [m.rule_id, m.count]), [['IRON-SEC-01', 1]])
})

console.log('\n# shape()：模型真正读到的那一层')

check('report 分支保留原文并带标记', () => {
  const text = shape({ status: 'completed', report })
  assert.match(text, /\[IRON-SEC-01\]（known_false_positive）/)
  assert.match(text, /已知误报标记/)
  assert.match(text, /MAT-CI-01/) // 非误报条目没有被吞
})

check('没有误报命中时 text 与 report 一致（不破坏既有契约）', () => {
  const clean = '## 审计报告\n普通结论'
  assert.equal(shape({ status: 'completed', report: clean }), clean)
})

check('报告读不回时兜底为「本次无报告，不可评」，不再要求去 read 原始落盘文件', () => {
  const text = shape({ status: 'completed', file_path: '/tmp/report.md', chars: 9999 })
  assert.match(text, /本次无报告，不可评/)
  assert.match(text, /内核返回体整体落盘：\/tmp\/report\.md（9999 字符）/)
  assert.doesNotMatch(text, /请用 read 工具读取该文件/)
  assert.doesNotMatch(text, /AGENT-SEC-36/)
  assert.match(text, /IRON-SEC-01/)
})

check('report + report_path：读完整报告统计命中，给出路径但不内联全文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'known-fp-report-'))
  const fullPath = join(dir, 'full.md')
  try {
    writeFileSync(fullPath, [
      '|gov|security|critical|src/a.js:1|[IRON-SEC-01] 硬编码凭据|',
      '|agent|tool_misuse|blocker|src/b.js:2|[AGENT-SEC-36] 命令注入（Node）|',
    ].join('\n'), 'utf8')
    const text = shape({ status: 'completed', report: '## 摘要\n只看摘要', report_path: fullPath })
    assert.match(text, /## 摘要/)
    assert.match(text, /完整报告已落盘/)
    assert.ok(text.includes(fullPath))
    assert.match(text, /`IRON-SEC-01`（硬编码凭据）× 1/)
    assert.doesNotMatch(text, /AGENT-SEC-36/)
    assert.doesNotMatch(text, /\[IRON-SEC-01\] 硬编码凭据/) // 不把全文塞回上下文
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('report + report_path 但没有误报命中：输出与 report 完全一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'known-fp-report-clean-'))
  const fullPath = join(dir, 'full.md')
  try {
    writeFileSync(fullPath, '|matu|cicd|info||[MAT-CI-02] 容器化|', 'utf8')
    assert.equal(shape({ status: 'completed', report: '## 摘要\n无细节', report_path: fullPath }), '## 摘要\n无细节')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('\n# 默认摘要：已知误报单列，不进高危汇总')

check('summary 剔除已知误报的级别计数，明细仍保留并标注', () => {
  const dir = mkdtempSync(join(tmpdir(), 'known-fp-summary-'))
  const findingsPath = join(dir, 'audit_findings_test.json')
  try {
    writeFileSync(findingsPath, JSON.stringify({
      findings: [
        { severity: 'high', rule: 'IRON-SEC-01', title: '[IRON-SEC-01] 硬编码凭据', file_path: 'src/a.ts', line: 1 },
        { severity: 'critical', rule: 'X-SEC-01', title: '[X-SEC-01] 真问题', file_path: 'src/b.ts', line: 2 },
        { severity: 'high', rule: 'PITFALL-01', title: '[PITFALL-01] 真问题', file_path: 'src/c.ts', line: 3 },
      ],
    }), 'utf8')
    const text = shape({
      status: 'completed',
      summary: { total_files: 10, total_lines: 100, findings: 3, high: 2, medium: 0, low: 0 },
      findings_path: findingsPath,
    })
    // 首行就给出拆分：3 条里 1 条是已知误报，可行动 2 条；不用先翻明细。
    assert.match(text, /共 3 条发现（可行动 2 \+ 已知误报 1）。/)
    // 逐条 severity 计数只数真问题：critical 1 · high 1（IRON-SEC-01 被剔除）。
    assert.match(text, /按严重级别（findings\.severity，逐条原始级别，已剔除已知误报 1 条）：critical 1 · high 1/)
    // 单独计数，写明不计入高危汇总，并保留原始级别。
    assert.match(text, /已知误报（单独计数[^\n]*：IRON-SEC-01 1（high 1）/)
    // 内核 tier 的 high 也扣掉这条已知误报（2 → 1）。
    assert.match(text, /按检测器 tier（审计 summary，聚合分级，已扣除已知误报 1 条）：high 1/)

    // 明细页仍返回这条并标注 known_false_positive（不删条目）。
    const detail = shape({ status: 'completed', findings_path: findingsPath }, { detail: 'findings' })
    assert.match(detail, /IRON-SEC-01（known_false_positive）/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('\n# 人话报告口径不变')

check('误报仍归入 ignore，不因为共享重构而回到「要你管」', () => {
  const { ignore, mustDecide } = classifyFindings([
    { title: '[IRON-SEC-01] 硬编码凭据', severity: 'critical', kind: 'defect' },
    { title: '[X-SEC-01] 真问题', severity: 'critical', kind: 'defect' },
  ])
  assert.equal(ignore.length, 1)
  assert.equal(mustDecide.length, 1)
  assert.match(mustDecide[0].title, /X-SEC-01/)
})

console.log(`\n${passed} checks passed`)
