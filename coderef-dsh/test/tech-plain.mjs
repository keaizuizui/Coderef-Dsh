/**
 * 技术汇报人话渲染器测试。
 *
 * 重点不是「能渲染」，而是「不撒谎、不编造、可核对」：
 * - 已知误报必须被扔掉，且说清楚为什么；
 * - 分类口径固定，数字全部来自输入；
 * - 每条问题优先给具体风险与动作（不再套固定三问 / 二选一）；
 * - 输出里不能残留带方括号的原始规则编号。
 */
import assert from 'node:assert/strict'

import {
  KNOWN_FALSE_POSITIVES,
  classifyFindings,
  renderTechReport,
} from '../src/report/tech-plain.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

// —— 固定样本 ——
const fpInjection = {
  tool: 'agent', category: 'tool_misuse', severity: 'blocker', kind: 'defect',
  title: '[IRON-SEC-01] 硬编码凭据',
}
const fpCredential = {
  tool: 'gov', category: 'security', severity: 'critical', kind: 'defect',
  title: '[IRON-SEC-01] 硬编码凭据',
}
const infoItem = {
  tool: 'matu', category: 'cicd', severity: 'info', kind: 'advice',
  title: '[MAT-CI-02] 容器化 - warn',
}
const suggestionItem = {
  tool: 'matu', category: 'quality', severity: 'medium', kind: 'suggestion',
  title: '建议补充一份说明',
}
const docsItem = {
  tool: 'integ', category: 'doc_coverage', severity: 'high', kind: 'defect',
  title: '项目没有 docs/ 目录',
  detail: '项目没有 docs/ 目录',
}
const lowItem = {
  tool: 'sca', category: 'dependency_scan', severity: 'low', kind: 'defect',
  title: '依赖扫描完成：未发现已知漏洞',
}
const criticalItem = {
  tool: 'x', category: 'security', severity: 'critical', kind: 'defect',
  title: '[X-SEC-01] 数据库可被直接导出',
}
const blockerItem = {
  tool: 'x', category: 'security', severity: 'blocker', kind: 'defect',
  title: '[X-SEC-02] 登录可被绕过',
}
const highItem = {
  tool: 'x', category: 'security', severity: 'high', kind: 'defect',
  title: '[X-SEC-03] 高权限接口无校验',
}
const mediumItem = {
  tool: 'matu', category: 'monitoring', severity: 'medium', kind: 'defect',
  title: '[MAT-MON-01] 日志系统 - fail',
}

const fixture = [
  fpInjection, fpCredential, infoItem, suggestionItem, docsItem, lowItem,
  criticalItem, blockerItem, highItem, mediumItem,
]

check('KNOWN_FALSE_POSITIVES 冻结且只保留 IRON-SEC-01（AGENT-SEC-36 整条豁免已移除）', () => {
  assert.ok(Object.isFrozen(KNOWN_FALSE_POSITIVES))
  assert.ok(!('AGENT-SEC-36' in KNOWN_FALSE_POSITIVES))
  assert.ok('IRON-SEC-01' in KNOWN_FALSE_POSITIVES)
})

check('重复的 IRON-SEC-01 条目同样归入 ignore', () => {
  const { ignore } = classifyFindings([fpInjection])
  assert.equal(ignore.length, 1)
})

check('IRON-SEC-01 硬编码凭据被归入 ignore', () => {
  const { ignore } = classifyFindings([fpCredential])
  assert.equal(ignore.length, 1)
})

check('info 与 kind:suggestion 被归入 ignore', () => {
  const { ignore } = classifyFindings([infoItem, suggestionItem])
  assert.equal(ignore.length, 2)
})

check('low 与「没有 docs/ 目录」检查项被归入 ignore', () => {
  const { ignore } = classifyFindings([lowItem, docsItem])
  assert.equal(ignore.length, 2)
})

check('critical / blocker / high 非误报归入 mustDecide', () => {
  const { mustDecide } = classifyFindings([criticalItem, blockerItem, highItem])
  assert.equal(mustDecide.length, 3)
})

check('medium 非误报归入 discuss', () => {
  const { discuss } = classifyFindings([mediumItem])
  assert.equal(discuss.length, 1)
})

check('stats 数字与输入完全一致', () => {
  const { stats } = classifyFindings(fixture)
  assert.equal(stats.total, 10)
  assert.equal(stats.ignoreCount, 6)
  assert.equal(stats.mustDecideCount, 3)
  assert.equal(stats.discussCount, 1)
  assert.equal(stats.filteredRatio, 0.6)
})

check('输出含「不用你管」段，且把误报说清楚', () => {
  const out = renderTechReport(fixture)
  assert.ok(out.includes('先说不用你管的'))
  assert.ok(out.includes('不用你管'))
  assert.ok(out.includes('误报'))
})

check('待办问题优先给具体风险与动作，不再套固定三问与二选一', () => {
  const out = renderTechReport([criticalItem, mediumItem])
  assert.equal(out.includes('**这是什么意思？**'), false)
  assert.equal(out.includes('**为什么重要？**'), false)
  assert.equal(out.includes('**你需要做什么？**'), false)
  assert.equal(out.includes('选项：'), false)
  assert.ok(out.includes('**风险**'))
  assert.ok(out.includes('**建议动作**'))
  assert.ok(out.includes('规则 X-SEC-01'))
  assert.ok(out.includes('规则 MAT-MON-01'))
  assert.ok(out.includes('工程化补强清单'), 'matu 类中危项收敛为简短清单，不逐条展开')
})

check('输出不残留 [RULE-ID] 原始编号', () => {
  const out = renderTechReport(fixture)
  assert.ok(!out.includes('[AGENT-SEC-36]'))
  assert.ok(!out.includes('[IRON-SEC-01]'))
  assert.ok(!out.includes('[X-SEC-01]'))
  assert.ok(!/\[[A-Z]+-[A-Z]+-\d+\]/.test(out))
})

check('空 findings 不崩溃且有明确文案', () => {
  const out = renderTechReport([])
  assert.equal(typeof out, 'string')
  assert.ok(out.length > 0)
  assert.ok(out.includes('发现 0 条'))
  assert.ok(out.includes('没有需要你拍板的事'))
})

check('数字来自输入，换数量输出随之变化', () => {
  const small = renderTechReport([criticalItem, mediumItem, fpInjection])
  const big = renderTechReport(fixture)
  assert.ok(small.includes('发现 3 条'))
  assert.ok(small.includes('其中 1 条不用你管'))
  assert.ok(big.includes('发现 10 条'))
  assert.ok(big.includes('其中 6 条不用你管'))
})

check('没有 mustDecide 时明说，而不是留空', () => {
  const out = renderTechReport([mediumItem])
  assert.ok(out.includes('这次没有需要你拍板的事'))
})

check('有「如果只做一件事」且给出具体动作', () => {
  const out = renderTechReport(fixture)
  assert.ok(out.includes('## 如果只做一件事'))
  assert.ok(out.includes('先把「数据库可被直接导出」处理掉'))
})

check('Markdown 结构完整', () => {
  const out = renderTechReport(fixture)
  assert.ok(out.startsWith('# 技术汇报（给不懂代码的人看）'))
  assert.ok(out.includes('## 先说不用你管的'))
  assert.ok(out.includes('## 需要你拍板的'))
  assert.ok(out.includes('## 可以商量着办的'))
  assert.ok(out.includes('## 如果只做一件事'))
})

check('每次渲染结果稳定（纯函数，无隐藏状态）', () => {
  assert.equal(renderTechReport(fixture), renderTechReport(fixture))
})

console.log(`\n  ${passed} checks passed`)
