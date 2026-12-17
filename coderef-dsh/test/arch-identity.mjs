/**
 * `coderef_arch_identity`：架构身份文件的模型入口。
 *
 * 内核有这条工具（`tools/list` 可见），6.X 原来没有声明——模型看不见入口，
 * 侧栏那行「无架构身份数据」永远等不到人触发产出。这里锁住三件事：
 *   1. 声明存在且参数从模型侧映射到内核侧（相对路径按项目根解析、max_items 夹取）；
 *   2. 断言只放行「有 identity 数组 + 有回写路径 + status ∈ {ok, unknown}」的返回；
 *   3. 渲染说清「ok 几组 / unknown 为什么」，不把 payload 整包倒给模型。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import { KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
import { archIdentityToolSpec, assertArchIdentity, renderArchIdentity } from '../src/tools/declarations/arch-identity.js'

let passed = 0
const check = (label, fn) => {
  fn()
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

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

const OK_PAYLOAD = {
  schema_version: 1,
  generated_by: 'coderef_arch_identity',
  status: 'ok',
  reason: '仅依据知识图谱 CALLS 证据',
  identity: [
    {
      class_name: 'SessionStore',
      name: 'SessionStore',
      verdicts: ['活跃真身（至少 2 处生产引用）'],
      copies: [{ file: 'core/session.py' }, { file: 'core/legacy/session.py' }],
      refs: [{ file: 'core/app.py', line: 42, sym: 'main' }],
    },
  ],
  path: '.coderef/arch/identity.json',
  count: 1,
}

const UNKNOWN_PAYLOAD = {
  schema_version: 1,
  generated_by: 'coderef_arch_identity',
  status: 'unknown',
  reason: '知识图谱不存在，未自动构建；架构身份未判定（如需判定请先显式构建图谱）',
  identity: [],
  path: '.coderef/arch/identity.json',
  count: 0,
}

console.log('\n# 声明与参数映射')
check('注册表里恰好一条 arch_identity，kernelTool 与内核同名', () => {
  const specs = KERNEL_TOOL_SPECS
    .map(build => build({ backend: fakeBackend(OK_PAYLOAD), projectRoot: '/project' }))
    .filter(spec => spec.name === 'coderef_arch_identity')
  assert.equal(specs.length, 1)
  assert.equal(specs[0].kernelTool, 'coderef_arch_identity')
  assert.equal(typeof specs[0].assert, 'function')
  assert.equal(typeof specs[0].render, 'function')
})

check('相对路径按项目根解析；max_items 夹到 1..200，缺省 20', () => {
  const spec = archIdentityToolSpec({ backend: fakeBackend(OK_PAYLOAD), projectRoot: '/project' })
  assert.deepEqual(spec.buildArgs({ path: 'pkg' }, { projectRoot: '/project' }), {
    project_path: '/project/pkg',
    max_items: 20,
  })
  assert.equal(spec.buildArgs({ max_items: 9999 }, { projectRoot: '/project' }).max_items, 200)
  assert.equal(spec.buildArgs({ max_items: 0 }, { projectRoot: '/project' }).max_items, 1)
  assert.equal(spec.buildArgs({ max_items: 'x' }, { projectRoot: '/project' }).max_items, 20)
})

check('空 project_path 显式拒绝，不落到 cwd', () => {
  const spec = archIdentityToolSpec({ backend: fakeBackend(OK_PAYLOAD), projectRoot: '' })
  assert.throws(() => spec.buildArgs({}, { projectRoot: '' }), /project_path 不能为空/)
})

console.log('\n# 断言：只放行有身份数组 + 回写路径的返回')
check('ok 返回：通过并给出组数', () => {
  const verdict = assertArchIdentity(OK_PAYLOAD)
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /1 组/)
})

check('unknown 是诚实降级：通过，但摘要写明未判定', () => {
  const verdict = assertArchIdentity(UNKNOWN_PAYLOAD)
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /未判定/)
  assert.match(verdict.summary, /图谱不存在/)
})

check('错误信封 / 缺 identity / 缺 path / 未知 status / count 不一致 → 拒绝', () => {
  assert.equal(assertArchIdentity({ status: 'error', error: 'boom' }).ok, false)
  assert.equal(assertArchIdentity({ ...OK_PAYLOAD, identity: undefined }).ok, false)
  assert.match(assertArchIdentity({ ...OK_PAYLOAD, identity: undefined }).reason, /identity/)
  assert.equal(assertArchIdentity({ ...OK_PAYLOAD, path: '' }).ok, false)
  assert.match(assertArchIdentity({ ...OK_PAYLOAD, path: '' }).reason, /path/)
  assert.equal(assertArchIdentity({ ...OK_PAYLOAD, status: 'weird' }).ok, false)
  assert.match(assertArchIdentity({ ...OK_PAYLOAD, count: 9 }).reason, /不一致/)
  assert.equal(assertArchIdentity(null).ok, false)
  assert.equal(assertArchIdentity([]).ok, false)
})

console.log('\n# 渲染：路径 + 组数 + verdict，不整包倒出')
check('ok：列出路径、组数、名称与 verdict，不含原始 JSON', () => {
  const blocks = renderArchIdentity(OK_PAYLOAD)
  const text = blocks.map(block => block.text).join('\n')
  assert.match(text, /identity\.json/)
  assert.match(text, /1 组/)
  assert.match(text, /SessionStore/)
  assert.match(text, /活跃真身/)
  assert.match(text, /不代表归属已定/)
  assert.doesNotMatch(text, /\{.*"copies".*\}/)
  assert.doesNotMatch(text, /\bundefined\b|\bNaN\b|\[object Object\]/)
})

check('unknown：写明未判定原因与空 identity，不冒充成功', () => {
  const text = renderArchIdentity(UNKNOWN_PAYLOAD).map(block => block.text).join('\n')
  assert.match(text, /未判定/)
  assert.match(text, /identity 为空/)
  assert.match(text, /unknown/)
})

check('畸形输入不抛错，返回一句可读结果', () => {
  assert.match(renderArchIdentity(null)[0].text, /没有可展示/)
  assert.match(renderArchIdentity({ identity: 'not-array' })[0].text, /没有可展示/)
})

console.log('\n# 经工厂调用：参数映射 + 断言 + 渲染全链路')
check('ok 返回经工厂放行，且只调用一次内核', async () => {
  const backend = fakeBackend(OK_PAYLOAD)
  const tool = createKernelTool(archIdentityToolSpec({ backend, projectRoot: '/project' }))
  const outcome = await tool.call({ path: 'pkg', max_items: 5 })
  assert.equal(outcome.isError, false, outcome.error?.message)
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].name, 'coderef_arch_identity')
  assert.deepEqual(backend.calls[0].args, { project_path: '/project/pkg', max_items: 5 })
  assert.match(textOf(outcome), /SessionStore/)
})

check('内核错误信封经工厂判为失败，不渲染成身份结论', async () => {
  const backend = fakeBackend({ status: 'error', error: 'db locked' })
  const tool = createKernelTool(archIdentityToolSpec({ backend, projectRoot: '/project' }))
  const outcome = await tool.call({})
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /db locked/)
})

console.log(`\n${passed} checks passed`)
