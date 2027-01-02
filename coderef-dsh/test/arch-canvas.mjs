/**
 * 架构画布声明的测试（`coderef_arch_canvas`）。
 *
 * 重点不是"工具能调通"，而是：
 *   1. 大段 HTML 真的写到 `<项目根>/.coderef/canvas/` 下的真实文件；
 *   2. render 只回路径 + 摘要，不把 HTML 正文塞进模型上下文；
 *   3. 声明参数与内核真实支持对齐：不宣称 view/output 等空转参数；title 透传；
 *      format=data 只回结构化数据（tree/semantics）。
 *
 * 假 backend 模拟内核：按 buildArgs 传来的参数写一份几十 KB 的 HTML，
 * 并**故意**把整份 HTML 塞回返回体——渲染层必须无视它。
 *
 * 零依赖：只用 node: 内置模块 + 假 backend。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import {
  archCanvasToolSpec,
  assertArchCanvas,
  isCanvasPath,
  resolveCanvasOutput,
} from '../src/tools/declarations/arch-canvas.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 建一个把结果交给假内核的工具。 */
function tool(responder, projectRoot) {
  const backend = {
    available: true,
    async call(name, args, options) {
      return responder(name, args, options)
    },
  }
  return createKernelTool(archCanvasToolSpec({ backend, projectRoot }))
}

const projectRoot = mkdtempSync(join(tmpdir(), 'coderef-arch-canvas-'))
const canvasDir = join(projectRoot, '.coderef', 'canvas')
const BIG_HTML = `<!doctype html><html><body>${'架构画布正文'.repeat(4000)}</body></html>`
process.on('exit', () => rmSync(projectRoot, { recursive: true, force: true }))

console.log('\n# coderef_arch_canvas: HTML 落盘 / 渲染脱敏 / 越界防护')

// 假内核：记录收到的参数；把 HTML 真正写到 output_dir，并把整份 HTML 故意塞回返回体。
const seen = []
const { call } = tool((name, args) => {
  seen.push(args)
  if (args.format === 'data') {
    return {
      status: 'completed',
      tool: name,
      format: 'data',
      project_path: projectRoot,
      tree: { modules: ['ui', 'core'], edges: [['ui', 'core']] },
      semantics: { lanes: [{ name: '业务' }], nodes: [], edges: [], clusters: [] },
      html_body: BIG_HTML,
      usage: '可直接读取 semantics.lanes / semantics.edges',
    }
  }
  mkdirSync(canvasDir, { recursive: true })
  // Mimic the real kernel: it takes output_dir and generates its own filename.
  mkdirSync(args.output_dir, { recursive: true })
  const written = join(args.output_dir, 'arch_canvas.html')
  writeFileSync(written, BIG_HTML, 'utf8')
  return {
    ok: true,
    tool: name,
    result_path: written,
    status: 'completed',
    message: '架构画布：12 个模块、18 条依赖边',
    nodes: 12,
    edges: 18,
    title: args.title,
    html_body: BIG_HTML,
    graph_html: BIG_HTML,
  }
}, projectRoot)

const outcome = await call({ title: '采购系统架构' })

await check('1. HTML 真的写成 .coderef/canvas/ 下的文件；title 透传、默认 format=html', () => {
  assert.equal(outcome.isError, false, `调用不应失败：${outcome.content?.[0]?.text}`)
  const file = join(canvasDir, 'arch_canvas.html')
  assert.equal(existsSync(file), true, `产物文件应存在：${file}`)
  assert.match(readFileSync(file, 'utf8'), /^<!doctype html>/)
  assert.equal(seen[0].format, 'html')
  assert.equal(seen[0].title, '采购系统架构')
})

await check('2. render 只回路径 + 摘要，不含大段 HTML', () => {
  const text = outcome.content[0].text
  assert.match(text, /\.coderef[/\\]canvas[/\\]arch_canvas\.html/)
  assert.match(text, /12 个模块、18 条依赖边/)
  assert.doesNotMatch(text, /架构画布正文/)
  assert.doesNotMatch(text, /<html>/)
  assert.ok(text.length < 500, `渲染长度 ${text.length} 过大，疑似夹带 HTML`)
})

await check('3. 声明与内核真实参数对齐：只剩 path/title/format，不宣称 view/output', () => {
  const spec = archCanvasToolSpec({ backend: {}, projectRoot })
  assert.deepEqual(Object.keys(spec.parameters.properties).sort(), ['format', 'path', 'title'])
  assert.deepEqual(spec.parameters.properties.format.enum, ['html', 'data'])
  // 模型仍传旧参数（view/output）时：既不报错也不透传给内核（内核本来就不读）。
  const mapped = spec.buildArgs({ view: 'deps', output: '../evil.html' }, { projectRoot })
  assert.equal('view' in mapped, false)
  assert.equal('output' in mapped, false)
  assert.equal(mapped.output_dir, canvasDir)
  // 输出文件名越界防护仍保留在导出的 resolveCanvasOutput（canvas-board / canvas/write 共用）。
  for (const bad of ['../evil.html', '/tmp/evil.html', 'sub/evil.html', 'evil.js', '..\\evil.html']) {
    assert.throws(() => resolveCanvasOutput(projectRoot, bad), /越界|非法/, `应拒绝：${bad}`)
  }
})

await check('4. assert 只认 canvas 目录下的产物路径', () => {
  const file = join(canvasDir, 'arch_canvas.html')
  assert.equal(assertArchCanvas({ ok: true, result_path: file, message: 'ok' }, canvasDir).ok, true)
  assert.equal(assertArchCanvas({ ok: true, result_path: '/tmp/evil.html', message: 'ok' }, canvasDir).ok, false)
  assert.equal(assertArchCanvas({ ok: true, message: 'ok' }, canvasDir).ok, false)
})

await check('5. 相似后缀与纯字符串前缀都不算落在 canvas 目录内', () => {
  // 合成输入（非内核返回）：只借用路径形状，不冒充真内核产物。
  const lookalike = join(tmpdir(), 'not.coderef', 'canvas', 'a.html')
  const sibling = join(`${canvasDir}-evil`, 'a.html')
  for (const bad of [lookalike, sibling]) {
    const verdict = assertArchCanvas({ ok: true, result_path: bad, message: 'ok' }, canvasDir)
    assert.equal(verdict.ok, false, `越界路径不应通过：${bad}`)
    assert.match(verdict.reason, /不在 .coderef\/canvas\/ 内/)
  }
  const good = join(canvasDir, 'arch_canvas.html')
  assert.equal(assertArchCanvas({ ok: true, result_path: good, message: 'ok' }, canvasDir).ok, true)
})

await check('6. isCanvasPath 已导出，供 flow-canvas 复用同一套边界检查', () => {
  // 合成输入（非内核返回）：只借用路径形状，不冒充真内核产物。
  assert.equal(typeof isCanvasPath, 'function', 'isCanvasPath 必须导出')
  assert.equal(isCanvasPath(join(canvasDir, 'a.html'), canvasDir), true)
  assert.equal(isCanvasPath(join(tmpdir(), 'not.coderef', 'canvas', 'a.html'), canvasDir), false)
  assert.equal(isCanvasPath(join(`${canvasDir}-evil`, 'a.html'), canvasDir), false)
  assert.equal(isCanvasPath(join(canvasDir, 'sub', 'a.html'), canvasDir), false)
})

await check('7. format=data 只回结构化数据（tree/semantics），不要求产物路径、不调用模型', async () => {
  const dataOutcome = await call({ format: 'data' })
  assert.equal(dataOutcome.isError, false, `data 模式不应失败：${dataOutcome.content?.[0]?.text}`)
  const mapped = seen[seen.length - 1]
  assert.equal(mapped.format, 'data')
  assert.equal(mapped.flow_use_llm, false, 'data 模式必须显式关闭语义 LLM 调用')
  const text = dataOutcome.content[0].text
  assert.match(text, /format=data/)
  assert.match(text, /"modules":\["ui","core"\]/)
  assert.match(text, /"lanes":\[\{"name":"业务"\}\]/)
  assert.doesNotMatch(text, /架构画布正文/)
  assert.equal(assertArchCanvas({ status: 'completed', format: 'data', tree: {} }, canvasDir).ok, true)
  assert.equal(assertArchCanvas({ status: 'completed', format: 'data' }, canvasDir).ok, false)
})

console.log(`\n${passed} passed`)
