/**
 * coderef_replicate_apply 声明测试（阶段十三 M1）。真断言：合法落地渲染成人话、
 * 非法参数（尤其字符串型 overwrite）正确降级，running 与计数矛盾被拒。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  replicateApplyToolSpec, createReplicateApplyToolDefinition,
  buildReplicateApplyArgs, assertReplicateApply, renderReplicateApply,
} from '../src/tools/declarations/replicate-apply.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }
const textOf = value => (Array.isArray(value) ? value : (value?.content ?? [])).map(block => block.text ?? '').join('\n')

function fakeTool(answer) {
  const calls = []
  const backend = {
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const spec = replicateApplyToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createReplicateApplyToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const OK = {
  ok: true, canonical: 'retry-engine',
  target_dir: '/target/coderef-replicate-apply',
  manifest_file: '/target/coderef-replicate-apply/manifest.json',
  written: [{ path: 'replicate_template.py' }], written_count: 1,
  conflicts: [], conflict_count: 0,
  missing_optional: ['migration_guide'],
  summary: '落地完成',
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OK)
    assert.equal(spec.name, 'coderef_replicate_apply')
    assert.equal(spec.kernelTool, 'coderef_replicate_apply')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.equal(definition.name, 'coderef_replicate_apply')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，canonical 必填，additionalProperties:false', () => {
    const { definition } = fakeTool(OK)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['canonical', 'filename', 'overwrite', 'target'])
    assert.ok(definition.parameters.required.includes('canonical'))
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，overwrite 默认 false，background=false', () => {
    const mapped = buildReplicateApplyArgs({ canonical: 'retry-engine' }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.overwrite, false)
    assert.equal(mapped.background, false)
  })
  await check('canonical 缺失 / target 空串 → 带工具名 TypeError', () => {
    assert.throws(() => buildReplicateApplyArgs({}, {}), /coderef_replicate_apply: canonical/)
    assert.throws(() => buildReplicateApplyArgs({ canonical: 'x', target: '' }, {}), /coderef_replicate_apply: target/)
  })
  await check('字符串型 overwrite 被拦下（内核 bool() 会误判 "false" 为 true）', () => {
    assert.throws(() => buildReplicateApplyArgs({ canonical: 'x', overwrite: 'false' }, {}), /coderef_replicate_apply: overwrite.*布尔/)
    assert.throws(() => buildReplicateApplyArgs({ canonical: 'x', overwrite: 0 }, {}), TypeError)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('正常落地：渲染出写入清单/冲突/清单路径，不是裸 JSON，护栏完整', async () => {
    const { tool, definition, calls } = fakeTool(OK)
    const outcome = await tool.call({ canonical: 'retry-engine' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /复刻落地/)
    assert.match(textOf(outcome), /replicate_template\.py/)
    assert.match(textOf(outcome), /未自动接入目标源码/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ canonical: 'retry-engine' })
    assert.match(value.report, /复刻落地/)
  })
  await check('冲突如实标注，未覆盖', () => {
    const text = textOf(renderReplicateApply({ ...OK, ok: false, conflicts: [{ path: 'a.py' }], conflict_count: 1, message: '存在文件冲突' }))
    assert.match(text, /冲突（未覆盖）/)
    assert.match(text, /a\.py/)
  })

  console.log('\n# 终态降级：running / 计数矛盾')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-apply' })
    const outcome = await tool.call({ canonical: 'x' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('written_count 与实际条数矛盾被拒绝', () => {
    const verdict = assertReplicateApply({ ...OK, written_count: 9 })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /计数不一致/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
