/**
 * 阶段十三 M6：`coderef_gov_workspace` 声明测试。
 *
 * 核心：堵住内核"零数据 → health_hint 良好"的已知缺陷。
 * 零数据必须写"不可评"，assert 拒绝、render 降级，绝不输出"良好"/空正面结论。
 *
 * 零新依赖；全部真断言。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  govWorkspaceToolSpec,
  createGovWorkspaceToolDefinition,
  assertGovWorkspace,
  shapeGovWorkspace,
  drivingCount,
  GOV_WORKSPACE_DEGRADED,
} from '../src/tools/declarations/gov-workspace.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function fakeBackend(answer) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
}

function tool(answer) {
  const backend = fakeBackend(answer)
  const spec = govWorkspaceToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { definition, call } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

/** 真实有数据的聚合结果（照 gov_workspace.py:aggregate 的字段）。 */
const healthyData = {
  ok: true,
  tool: 'coderef_gov_workspace',
  repo_count: 3,
  ok_count: 3,
  aggregate: {
    open_total: 12,
    open_high: 2,
    open_medium: 5,
    open_low: 5,
    recurred_total: 1,
    archived_total: 40,
    health_hint: '关注高优先级风险(open_high>0)',
  },
  repos_sorted: [
    { project: '/repo-a', ok: true, open_total: 8, open_high: 2,
      top_high: [{ id: 'G-1', title: '循环依赖' }] },
    { project: '/repo-b', ok: true, open_total: 4, open_high: 0 },
  ],
  repos: [],
  summary: { repo_count: 3, total_open: 12, total_high: 2, message: '跨仓聚合' },
}

/** 零数据：内核会把它包装成 health_hint "良好"——必须堵。 */
const zeroData = {
  ok: true,
  tool: 'coderef_gov_workspace',
  repo_count: 2,
  ok_count: 2,
  aggregate: {
    open_total: 0, open_high: 0, open_medium: 0, open_low: 0,
    recurred_total: 0, archived_total: 0, health_hint: '良好',
  },
  repos_sorted: [
    { project: '/repo-a', ok: true, open_total: 0, open_high: 0 },
    { project: '/repo-b', ok: true, open_total: 0, open_high: 0 },
  ],
  repos: [],
  summary: { repo_count: 2, total_open: 0, total_high: 0, message: '跨仓聚合' },
}

try {
  console.log('\n# 1. 声明面：什么时候该调 + 四道闸齐备')
  await check('name/kernelTool 正确，description 第一句写清"什么时候该调"', () => {
    const t = tool(healthyData)
    assert.equal(t.spec.name, 'coderef_gov_workspace')
    assert.equal(t.spec.kernelTool, 'coderef_gov_workspace')
    assert.match(t.spec.description, /用户要.*汇总治理状态.*时调用本工具/)
    const definition = createGovWorkspaceToolDefinition({ backend: t.backend, projectRoot: '/project' })
    assert.equal(definition.name, 'coderef_gov_workspace')
    assert.match(definition.description, /时调用本工具/)
  })
  await check('buildArgs 映射 projects，空数组退回项目根', async () => {
    const t = tool(healthyData)
    await t.call({ projects: ['/repo-a', '/repo-b'] })
    assert.deepEqual(t.backend.calls[0].args, { projects: ['/repo-a', '/repo-b'] })
    await t.call({ projects: [] })
    assert.deepEqual(t.backend.calls[1].args, { projects: ['/project'] })
    assert.equal('background' in t.spec.parameters.properties, false)
  })
  await check('降级措辞与驱动计数：全零 → 0，有数 → 正', () => {
    assert.equal(GOV_WORKSPACE_DEGRADED, '数据不足，不可评')
    assert.equal(drivingCount(zeroData), 0)
    assert.equal(drivingCount(healthyData), 12 + 2 + 5 + 5 + 1 + 40)
    assert.equal(drivingCount({ ok: true }), 0)
  })

  console.log('\n# 2. assert：有数据放行，零数据拒绝并写明"不可评"')
  await check('真实有数据被接受，summary 带仓库/open/高危数字且不含"良好"', () => {
    const verdict = assertGovWorkspace(healthyData)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /3\/3 仓|open 12|高危 2/)
    assert.doesNotMatch(verdict.summary, /良好/)
  })
  await check('零数据（health_hint:"良好"）被拒绝，reason 含"不可评"', async () => {
    const verdict = assertGovWorkspace(zeroData)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不可评/)
    const t = tool(zeroData)
    const outcome = await t.call({ projects: ['/repo-a', '/repo-b'] })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /不可评/)
    assert.match(outcome.error.message, /health_hint.*良好/, '要点名内核的假正面结论')
  })
  await check('ok_count=0（所有仓读取失败）被拒绝，不看 health_hint', async () => {
    const failed = { ...zeroData, ok_count: 0, repos_sorted: [] }
    assert.equal(assertGovWorkspace(failed).ok, false)
    const t = tool(failed)
    const outcome = await t.call({ projects: ['/repo-a'] })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /不可评|没有任何仓库读取成功/)
  })
  await check('ok:false / 缺 aggregate / 后台态被拒绝', () => {
    assert.equal(assertGovWorkspace({ ok: false, error: '聚合失败' }).ok, false)
    assert.equal(assertGovWorkspace({ ok: true, repo_count: 1 }).ok, false)
    assert.equal(assertGovWorkspace({ status: 'running', task_id: 'x' }).ok, false)
    assert.equal(assertGovWorkspace(null).ok, false)
  })

  console.log('\n# 3. render：人话 + 零数据降级，绝不输出"良好"')
  await check('有数据渲染成数字清单（open/高危/仓库降序），不带 health_hint', async () => {
    const t = tool(healthyData)
    const outcome = await t.call({ projects: ['/repo-a', '/repo-b'] })
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /跨仓治理状态/)
    assert.match(text, /open 工作项 12|高危 2/)
    assert.match(text, /\/repo-a/)
    assert.match(text, /确定性聚合数字/)
    assert.doesNotMatch(text, /良好/)
    assert.equal(text.includes('{'), false, '不要 JSON 倒进上下文')
  })
  await check('零数据即使直接渲染也降级"不可评"，绝不输出"良好"', async () => {
    const text = shapeGovWorkspace(zeroData)
    assert.match(text, /不可评/)
    assert.match(text, /计数全为 0/)
    assert.doesNotMatch(text, /良好/, '零数据时不能出现"良好"')
    assert.doesNotMatch(text, /状态：良好|一切正常/)
  })
  await check('直接渲染所有仓失败 / 非对象也降级"不可评"', () => {
    const failed = shapeGovWorkspace({ ...zeroData, ok_count: 0 })
    assert.match(failed, /不可评/)
    assert.doesNotMatch(failed, /良好/)
    assert.match(shapeGovWorkspace(null), /不可评/)
    const running = shapeGovWorkspace({ status: 'running', task_id: 'x' })
    assert.match(running, /不可评/)
    assert.doesNotMatch(running, /良好/)
  })
  await check('有数据但 open_high=0 也不输出"良好"（只报数字不下空泛判断）', () => {
    const noHigh = {
      ...healthyData,
      aggregate: { ...healthyData.aggregate, open_high: 0, health_hint: '良好' },
    }
    assert.equal(assertGovWorkspace(noHigh).ok, true, '有其它计数就不是零数据')
    const text = shapeGovWorkspace(noHigh)
    assert.match(text, /高危 0/)
    assert.doesNotMatch(text, /良好/, '有数据时也不渲染 health_hint 的空泛"良好"')
  })
} finally {
  // 无临时文件
}

console.log(`\n${passed} checks passed`)
