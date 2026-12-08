/**
 * `coderef_frontend` 声明的 4 条真断言。
 *
 * 关键不是"内核有没有报错"，而是渲染出来的话有没有越界：
 *   - 正常结论必须带"静态审查，不替代运行时验证"；
 *   - 零命中只能降级成"没发现线索，不等于无问题"；
 *   - 非法 category / 串台回显必须被挡在四道闸之外；
 *   - running 是进度，永远不能被当结论。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertFrontend,
  frontendToolSpec,
  shapeFrontend,
} from '../src/tools/declarations/frontend.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 内核替身：记录调用，用固定载荷应答。 */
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
  const spec = frontendToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { call, definition } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

/** 内核正常产出：2 条前端静态发现。 */
const VALID = {
  ok: true,
  status: 'completed',
  tool: 'coderef_frontend',
  project_path: '/project',
  categories: ['a11y', 'perf'],
  findings: [
    {
      title: '图片缺少 alt', category: 'a11y', file: 'src/page.tsx', line: 12,
      tier: 'high', suggestion: '补 alt 文本',
    },
    {
      title: '未设置图片尺寸', category: 'perf', file: 'src/page.tsx', line: 20,
      tier: 'low', suggestion: '写明 width / height',
    },
  ],
  buttons: [], menu_tree: [], partial: false,
  summary: '静态审查发现 2 条线索（high 1 / low 1），扫描 3 个文件。',
}

/** 内核跑完但零命中：最容易被读成"前端没问题"的形状。 */
const ZERO = {
  ok: true,
  status: 'completed',
  tool: 'coderef_frontend',
  project_path: '/project',
  findings: [],
  buttons: [], menu_tree: [], partial: false,
  summary: '静态规则未命中（扫描 3 个文件）。',
}

console.log('\n# coderef_frontend 声明：四道闸 + 静态审查边界')

await check('1. 正常渲染：明细 / 计数 / 静态审查不替代运行时验证', async () => {
  const { backend, spec, definition, call } = tool(VALID)

  // 声明的形状：名字、内核工具名、四道闸齐全。
  assert.equal(spec.name, 'coderef_frontend')
  assert.equal(spec.kernelTool, 'coderef_frontend')
  assert.equal(typeof spec.buildArgs, 'function')
  assert.equal(typeof spec.assert, 'function')
  assert.equal(typeof spec.render, 'function')
  assert.match(spec.description, /静态审查，不替代运行时验证/)
  assert.equal(definition.name, 'coderef_frontend')

  const outcome = await call({ path: 'web', categories: ['a11y', 'perf'] })
  assert.equal(outcome.isError, false)
  // 第 1 闸：强制同步 + 参数映射。
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].name, 'coderef_frontend')
  assert.equal(backend.calls[0].args.project_path, 'web')
  assert.equal(backend.calls[0].args.background, false)
  assert.deepEqual(backend.calls[0].args.categories, ['a11y', 'perf'])

  const text = textOf(outcome)
  assert.match(text, /前端静态审查/)
  assert.match(text, /静态审查，不替代运行时验证/)
  assert.match(text, /图片缺少 alt/)
  assert.match(text, /src\/page\.tsx:12/)
  assert.match(text, /补 alt 文本/)
  assert.match(text, /high 1/)
  assert.match(outcome.summary, /2 条线索/)
})

await check('2. 零数据降级：零命中不等于页面无问题', async () => {
  const { call } = tool(ZERO)
  const outcome = await call({})
  assert.equal(outcome.isError, false)
  const text = textOf(outcome)
  assert.match(text, /静态规则零命中/)
  assert.match(text, /这不等于页面没有问题/)
  assert.match(text, /静态审查，不替代运行时验证/)
  assert.doesNotMatch(text, /前端静态审查通过/)

  const verdict = assertFrontend(ZERO)
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /零命中/)
  assert.match(verdict.summary, /不等于页面无问题/)
})

await check('3. 非法参数 / 串台降级：被挡在内核调用之前或断言里', async () => {
  const backend = fakeBackend(VALID)
  const spec = frontendToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { call } = createKernelTool(spec)

  const badCategory = await call({ categories: ['bogus'] })
  assert.equal(badCategory.isError, true)
  assert.match(badCategory.error.message, /categories/)
  const emptyCategory = await call({ categories: [] })
  assert.equal(emptyCategory.isError, true)
  // 非法参数在 buildArgs 就被挡住，不该惊动内核。
  assert.equal(backend.calls.length, 0)

  // 串台：回显成 scan 的结论不能算到 frontend 名下。
  const crosstalk = tool({ ...VALID, tool: 'coderef_scan' })
  const cross = await crosstalk.call({})
  assert.equal(cross.isError, true)
  assert.match(cross.error.message, /串台/)
  const mixed = assertFrontend({ ...VALID, tool: 'coderef_scan' })
  assert.equal(mixed.ok, false)
  assert.match(mixed.reason, /串台/)

  // Real kernel's summary is text; an object summary is not a deliverable.
  const broken = assertFrontend({ ...VALID, summary: { findings: 99 } })
  assert.equal(broken.ok, false)
  assert.match(broken.reason, /summary/)
})

await check('4. running 拒绝：进度不是结论', async () => {
  const running = { status: 'running', task_id: 't-frontend-1' }
  const { call } = tool(running)
  const outcome = await call({})
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /running/)

  const verdict = assertFrontend(running)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /running/)
  // 即便被直接渲染，也不许把运行中写成结论。
  assert.match(shapeFrontend(running), /进度不是结论/)
})

console.log(`\n${passed} passed\n`)
