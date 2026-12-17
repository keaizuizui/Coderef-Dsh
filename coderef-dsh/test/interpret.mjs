/**
 * `coderef_interpret` 声明测试。核心不是"工具能调通"，而是两条护栏：
 *   1. 坏路径（patch 0005 之前会被物化并返回 ok:true 假健康解读）在 buildArgs
 *      就被拦住，assert 再拒绝 ok:true 却无可核验字段/产物的空壳回答；
 *   2. 零数据（未审计）写"不可评"，不给健康分、不写"良好/满分"。
 *
 * 零新依赖：node 内置 + 假 backend。kernel 复现脚本是 test/interpret-repro.mjs，
 * 本文件只读声明，不碰它。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertInterpret,
  createInterpretToolDefinition,
  interpretToolSpec,
  shapeInterpret,
} from '../src/tools/declarations/interpret.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-interpret-test-'))
const badPath = join(root, 'never-existed')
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

function build(answer) {
  const backend = fakeBackend(answer)
  return { backend, tool: createKernelTool(interpretToolSpec({ backend, projectRoot: root })) }
}

const HEALTH_AUDITED = {
  ok: true,
  action: 'health',
  tool: 'coderef_interpret',
  project_path: root,
  audit_ran: true,
  score: 82,
  score_label: '良好',
  findings_count: 5,
  tally: { high: 2, medium: 2, low: 1 },
  top_risks: ['空指针风险', '边界越界'],
  data_source: 'audit_findings',
  data_stale: false,
  kg_stats: { nodes: 120 },
  prompt: { prompt_count: 3 },
  summary: '健康分 82/100（良好），共 5 条审计发现',
  envelope: { internal: 'SHOULD_NOT_LEAK_INTO_CONTEXT' },
}

const HEALTH_ZERO = {
  ok: true,
  action: 'health',
  tool: 'coderef_interpret',
  project_path: root,
  audit_ran: false,
  score: null,
  score_label: '未审计',
  findings_count: 0,
  data_source: 'none',
  scan_ts: null,
  kg_stats: null,
  prompt: { prompt_count: 0 },
  summary: '尚未运行 coderef_audit，无法给出健康分（未审计 ≠ 无风险）',
  envelope: { internal: 'SHOULD_NOT_LEAK_INTO_CONTEXT' },
}

try {
  console.log('\n# schema：人话解读，参数对齐 manifest')
  await check('name/kernelTool 均为 coderef_interpret，description 第一句写"什么时候该调"', () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(spec.name, 'coderef_interpret')
    assert.equal(spec.kernelTool, 'coderef_interpret')
    assert.match(spec.description, /给我一份人能读的报告，不要 JSON/)
    const definition = createInterpretToolDefinition({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(definition.name, 'coderef_interpret')
    assert.match(definition.description, /给我一份人能读的报告，不要 JSON/)
    // dashboard 不再自称「唯一入口」：五 Tab 页是技术深挖页，用户入口是人话报告。
    assert.doesNotMatch(spec.description, /唯一入口/)
    assert.match(spec.description, /人话报告/)
  })
  await check('parameters 覆盖 manifest 的 action/out_format，且不暴露 background', () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.deepEqual(Object.keys(spec.parameters.properties), ['path', 'action', 'out_format'])
    assert.deepEqual(spec.parameters.properties.action.enum, ['health', 'dashboard', 'wiki', 'prompt', 'assets', 'scorecard'])
    assert.deepEqual(spec.parameters.properties.out_format.enum, ['json', 'text', 'html'])
    assert.equal('background' in spec.parameters.properties, false)
  })

  console.log('\n# 坏路径闸：buildArgs 拒路径 + assert 拒空壳 ok')
  await check('不存在的 project_path 在 buildArgs 就拒绝，内核一次都不调用', async () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.throws(() => spec.buildArgs({ path: badPath }, { projectRoot: root }), /不存在|物化/)

    const backend = fakeBackend(HEALTH_ZERO)
    const built = createKernelTool(interpretToolSpec({ backend, projectRoot: root }))
    const outcome = await built.call({ path: badPath, action: 'health' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /路径|不存在/)
    assert.equal(backend.calls.length, 0)
  })
  await check('ok:true 但无可核验字段/产物（旧坏路径形状）被 assert 拒绝', async () => {
    const fake = { ok: true, action: 'wiki', tool: 'coderef_interpret' }
    const verdict = assertInterpret(fake)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /可核验|坏路径|假 ok/)
    const { tool } = build(fake)
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /可核验|坏路径|假 ok/)
  })
  await check('未审计却给出健康分被拒绝，不许"满分"假绿', () => {
    const verdict = assertInterpret({ ...HEALTH_ZERO, score: 100 })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /未审计却给出健康分/)
  })
  await check('health 缺 audit_ran 的 ok:true 被拒绝（无法判断是否真审计）', () => {
    const verdict = assertInterpret({ ok: true, action: 'health', summary: '一切正常' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /audit_ran/)
  })
  await check('buildArgs 映射 action/out_format 且强制 background:false', () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    const mapped = spec.buildArgs({ path: root, action: 'dashboard', out_format: 'text' }, { projectRoot: root })
    assert.deepEqual(mapped, {
      project_path: root,
      action: 'dashboard',
      out_format: 'text',
      background: false,
    })
  })
  await check('相对路径 "." 按项目根解析，不丢给内核拒绝', () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(spec.buildArgs({ path: '.' }, { projectRoot: root }).project_path, root)
  })
  await check('scorecard 有显式入口：映射到内核、可断言、可渲染', async () => {
    const spec = interpretToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(spec.buildArgs({ action: 'scorecard' }, { projectRoot: root }).action, 'scorecard')
    const card = {
      ok: true,
      action: 'scorecard',
      tool: 'coderef_interpret',
      path: join(root, '.coderef', 'scorecard.json'),
      generated_at: '2026-12-17T10:00:00+08:00',
      overall: 72,
      dimensions: [{ id: 'security', status: 'ok', score: 80 }],
      summary: '记分卡已重算并落盘（生成于 2026-12-17T10:00:00+08:00）。',
    }
    assert.equal(assertInterpret(card).ok, true)
    const text = shapeInterpret(card)
    assert.match(text, /记分卡已重算/)
    assert.match(text, /scorecard\.json/)
    assert.match(text, /72\/100/)
    assert.match(text, /security=ok\(80\)/)
  })
  await check('未知 action 直接报错，不静默变成 health', async () => {
    const spec = interpretToolSpec({ backend: fakeBackend(HEALTH_ZERO), projectRoot: root })
    assert.throws(() => spec.buildArgs({ action: 'healthh' }, { projectRoot: root }), /未知 action/)
    const backend = fakeBackend(HEALTH_ZERO)
    const built = createKernelTool(interpretToolSpec({ backend, projectRoot: root }))
    const outcome = await built.call({ action: 'healthh' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /未知 action/)
    assert.equal(backend.calls.length, 0, '未知动作不该触达内核')
  })

  console.log('\n# 正常渲染：已审计给出人话读数，envelope 不进上下文')
  {
    const { backend, tool } = build(HEALTH_AUDITED)
    const outcome = await tool.call({ action: 'health' })
    const text = outcome.content[0].text
    await check('已审计的健康解读渲染成分数 + 高危清单 + 数据来源', () => {
      assert.equal(outcome.isError, false)
      assert.match(outcome.summary, /82\/100/)
      assert.match(text, /风险读数：82\/100（良好/)
      assert.match(text, /审计发现 5 条：高危 2 \/ 中危 2 \/ 低危 1/)
      assert.match(text, /高危清单：空指针风险、边界越界/)
      assert.match(text, /数据来源：audit_findings/)
      assert.match(text, /风险读数/)
      assert.match(text, /加权健康记分卡不是同一指标/)
      assert.equal(backend.calls[0].args.background, false)
    })
    await check('envelope / 原始 JSON 不进上下文', () => {
      assert.doesNotMatch(text, /SHOULD_NOT_LEAK_INTO_CONTEXT/)
      assert.doesNotMatch(text, /"envelope"/)
      assert.doesNotMatch(text, /"audit_ran"/)
    })
    await check('definition.execute 也返回同一份人话解读', async () => {
      const definition = createInterpretToolDefinition({ backend: fakeBackend(HEALTH_AUDITED), projectRoot: root })
      const value = await definition.execute({ action: 'health' })
      assert.match(value.report, /风险读数：82\/100（良好/)
    })
  }

  console.log('\n# 零数据：不可评，不给分、不写良好')
  await check('未审计健康解读通过断言但渲染"不可评"，没有良好/满分', async () => {
    const verdict = assertInterpret(HEALTH_ZERO)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /不可评/)

    const { tool } = build(HEALTH_ZERO)
    const outcome = await tool.call({ action: 'health' })
    const text = outcome.content[0].text
    assert.equal(outcome.isError, false)
    assert.match(text, /风险读数：不可评/)
    assert.match(text, /未审计 ≠ 无风险/)
    assert.doesNotMatch(text, /良好|满分|风险读数：\s*\d/)
    assert.doesNotMatch(text, /SHOULD_NOT_LEAK_INTO_CONTEXT/)
  })
  await check('错误信封（wiki 无 Key / dashboard 无审计）：按 K5 判 isError=true', async () => {
    const { tool } = build({
      ok: false,
      action: 'wiki',
      error: 'Wiki 需要 LLM，但当前未配置有效 API Key。',
      summary: '诚实阻断，不产出占位内容。',
    })
    const outcome = await tool.call({ action: 'wiki' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /内核返回错误/)
    assert.match(outcome.content[0].text, /API Key/)
    assert.doesNotMatch(outcome.content[0].text, /良好|满分/)
  })

  console.log('\n# 其他 action / running / spill')
  await check('dashboard 指向技术深挖页，并说清用户入口是人话报告', () => {
    const text = shapeInterpret({
      ok: true,
      action: 'dashboard',
      preferred_entry: join(root, '.coderef', 'report', 'html', 'index.html'),
      deduplicated: true,
      summary: '已存在项目评估台',
    })
    assert.match(text, /技术深挖页/)
    assert.match(text, /index\.html/)
    assert.match(text, /人话报告/)
    assert.doesNotMatch(text, /唯一用户入口/)
    assert.match(text, /不再单独产第二份仪表盘/)
  })
  await check('assets 零资产写"不可评"，不写成"项目没有创新"', () => {
    const text = shapeInterpret({
      ok: true, action: 'assets', asset_count: 0, assets: [], summary: '暂无已固化的创新资产。',
    })
    assert.match(text, /不可评/)
    assert.match(text, /不等于项目没有创新/)
  })
  await check('running/task_id 被拒绝，不当解读结论', async () => {
    const running = { status: 'running', task_id: 't-1' }
    assert.equal(assertInterpret(running).ok, false)
    const { tool } = build(running)
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /不可当结论/)
  })
  console.log('\n# spill: 读回载荷走白名单，读不回 fail-closed')
  await check('可读载荷：assert/shape 都读回载荷，不再让模型去读原始 spill 文件', async () => {
    // 合成输入（非内核返回）：伪造 spill 信封 + 落盘载荷，故意带内部字段。
    const spillFile = join(root, 'interpret_spill.json')
    writeFileSync(spillFile, JSON.stringify({
      ...HEALTH_AUDITED,
      envelope: { internal: 'SPILL_INTERNAL_SHOULD_NOT_LEAK' },
    }), 'utf8')
    const verdict = assertInterpret({ file_path: spillFile, chars: 5432 })
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /82\/100/)

    const text = shapeInterpret({ file_path: spillFile, chars: 5432 })
    assert.match(text, /风险读数：82\/100（良好/)
    assert.doesNotMatch(text, /SPILL_INTERNAL_SHOULD_NOT_LEAK/)
    assert.doesNotMatch(text, /请用 read 工具读取/)
    assert.doesNotMatch(text, /不要凭记忆复述/)

    const { tool } = build({ file_path: spillFile, chars: 5432 })
    const outcome = await tool.call({ action: 'health' })
    assert.equal(outcome.isError, false)
    assert.match(outcome.content[0].text, /风险读数：82\/100（良好/)
  })
  await check('载荷读不回：assert 拒绝、shape 不可评，不凭一个路径说已落盘', async () => {
    // 合成输入（非内核返回）：指向不存在的文件。
    const envelope = { file_path: join(root, 'never-existed-spill.json'), chars: 5432 }
    const verdict = assertInterpret(envelope)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /读不回|落盘/)

    const text = shapeInterpret(envelope)
    assert.match(text, /不可评|读不回/)
    assert.doesNotMatch(text, /请用 read 工具读取/)
    assert.doesNotMatch(text, /不要凭记忆复述/)

    const { tool } = build(envelope)
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /读不回|落盘/)
  })
  await check('载荷不是对象时同样 fail-closed', () => {
    // 合成输入（非内核返回）：载荷是数组。
    const spillFile = join(root, 'interpret_spill_array.json')
    writeFileSync(spillFile, JSON.stringify([{ ok: true, action: 'health' }]), 'utf8')
    assert.equal(assertInterpret({ file_path: spillFile, chars: 12 }).ok, false)
    assert.match(shapeInterpret({ file_path: spillFile, chars: 12 }), /不可评|读不回/)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
