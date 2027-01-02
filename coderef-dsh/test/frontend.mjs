/**
 * `coderef_frontend` 声明的 4 条真断言 + R8「categories 不再空转」。
 *
 * 关键不是"内核有没有报错"，而是渲染出来的话有没有越界：
 *   - 正常结论必须带"静态审查，不替代运行时验证"；
 *   - 零命中只能降级成"没发现线索，不等于无问题"；
 *   - 非法返回值 / 串台回显必须被挡在断言里；
 *   - running 是进度，永远不能被当结论。
 *
 * R8：内核 handlers_misc._frontend 不读 categories（FrontendInspector.inspect 没有
 * 这个参数），声明不再收 `categories`（收而不用 = 不实承诺）；findings 按内核真实
 * 形状 { category, finding, severity, suggestion } 断言与渲染（类别是中文六类 + 待确认/未分类）。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  FRONTEND_FINDING_CATEGORIES,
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

/** 内核正常产出（真实形状，frontend_inspector.py:994-1003）：2 条前端静态发现。 */
const VALID = {
  ok: true,
  status: 'completed',
  tool: 'coderef_frontend',
  project_path: '/project',
  findings: [
    {
      category: '可达性', finding: '图片缺少 alt', severity: 'high',
      suggestion: '补 alt 文本', verified: false, file: 'src/page.tsx', line: 12,
    },
    {
      category: '交互正确性', finding: '未设置图片尺寸', severity: 'low',
      suggestion: '写明 width / height', verified: false, file: 'src/page.tsx', line: 20,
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

  // R8：schema 不再声明 categories（内核不读，收了就是空转承诺）。
  assert.equal('categories' in spec.parameters.properties, false)
  assert.deepEqual(Object.keys(spec.parameters.properties).sort(), ['path'])

  const outcome = await call({ path: 'web' })
  assert.equal(outcome.isError, false)
  // 第 1 闸：强制同步 + 参数映射。
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].name, 'coderef_frontend')
  assert.equal(backend.calls[0].args.project_path, 'web')
  assert.equal(backend.calls[0].args.background, false)
  assert.equal('categories' in backend.calls[0].args, false)

  const text = textOf(outcome)
  assert.match(text, /前端静态审查/)
  assert.match(text, /静态审查，不替代运行时验证/)
  assert.match(text, /图片缺少 alt/)
  assert.match(text, /src\/page\.tsx:12/)
  assert.match(text, /补 alt 文本/)
  assert.match(text, /可达性/)
  assert.match(text, /high 1/)
  assert.match(outcome.summary, /2 条线索/)
})

await check('1b. R8：即使调用方塞 categories 也不转发给内核（不制造"筛选生效"的假象）', async () => {
  const { backend, spec, call } = tool(VALID)
  const outcome = await call({ path: 'web', categories: ['a11y', 'perf'] })
  assert.equal(outcome.isError, false)
  assert.equal('categories' in backend.calls[0].args, false)
  // 描述里不再有"只跑指定维度子集"的承诺。
  assert.doesNotMatch(spec.description, /categories/)
  assert.doesNotMatch(spec.description, /只跑指定/)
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

await check('3. 非法返回值 / 串台降级：被挡在断言里', async () => {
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

  // 内核不认识的 category（例如旧声明里编的 a11y）不是内核会产出的类别，拒绝。
  const bogusCategory = assertFrontend({
    ...VALID,
    findings: [{ category: 'a11y', finding: '图片缺少 alt' }],
  })
  assert.equal(bogusCategory.ok, false)
  assert.match(bogusCategory.reason, /不在内核支持清单内/)
  assert.equal(FRONTEND_FINDING_CATEGORIES.includes('待确认'), true)
  assert.equal(FRONTEND_FINDING_CATEGORIES.includes('a11y'), false)

  // 没有 title 也没有 finding 的发现说明不了问题，拒绝。
  const nameless = assertFrontend({ ...VALID, findings: [{ category: '可达性' }] })
  assert.equal(nameless.ok, false)
  assert.match(nameless.reason, /缺少 title\/finding/)

  // 内核真实形状（只有 finding 字段、没有 title）必须放行。
  const realShape = assertFrontend(VALID)
  assert.equal(realShape.ok, true)
  assert.match(realShape.summary, /2 条线索/)

  // 待确认（降级条）也属于内核真实类别。
  const pending = assertFrontend({
    ...VALID,
    findings: [{ category: '待确认', finding: '按钮 审查待确认：LLM 不可用', severity: 'low' }],
  })
  assert.equal(pending.ok, true)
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
