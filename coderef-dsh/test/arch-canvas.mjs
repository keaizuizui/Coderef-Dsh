/**
 * 架构画布声明的测试（`coderef_arch_canvas`）。
 *
 * 重点不是"工具能调通"，而是三件事：
 *   1. 大段 HTML 真的写到 `<项目根>/.coderef/canvas/` 下的真实文件；
 *   2. render 只回路径 + 摘要，不把 HTML 正文塞进模型上下文；
 *   3. buildArgs 拒绝越界输出路径（../、绝对路径、子目录、非 .html）。
 *
 * 假 backend 模拟内核：按 buildArgs 传来的 output_path 写一份几十 KB 的 HTML，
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

// 假内核：把 HTML 真正写到 output_path，并把整份 HTML 故意塞回返回体。
const { call } = tool((name, args) => {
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
    view: args.view,
    html_body: BIG_HTML,
    graph_html: BIG_HTML,
  }
}, projectRoot)

const outcome = await call({ view: 'deps', output: 'arch_canvas.html' })

await check('1. HTML 真的写成 .coderef/canvas/ 下的文件', () => {
  assert.equal(outcome.isError, false, `调用不应失败：${outcome.content?.[0]?.text}`)
  const file = join(canvasDir, 'arch_canvas.html')
  assert.equal(existsSync(file), true, `产物文件应存在：${file}`)
  assert.match(readFileSync(file, 'utf8'), /^<!doctype html>/)
})

await check('2. render 只回路径 + 摘要，不含大段 HTML', () => {
  const text = outcome.content[0].text
  assert.match(text, /\.coderef[/\\]canvas[/\\]arch_canvas\.html/)
  assert.match(text, /12 个模块、18 条依赖边/)
  assert.doesNotMatch(text, /架构画布正文/)
  assert.doesNotMatch(text, /<html>/)
  assert.ok(text.length < 500, `渲染长度 ${text.length} 过大，疑似夹带 HTML`)
})

await check('3. 非法输出路径被拒（防越界写）', () => {
  for (const bad of ['../evil.html', '/tmp/evil.html', 'sub/evil.html', 'evil.js', '..\\evil.html']) {
    assert.throws(() => resolveCanvasOutput(projectRoot, bad), /越界|非法/, `应拒绝：${bad}`)
  }
  // 经工具调用也必须在触达内核前被拦下。
  const { call: badCall } = tool(() => {
    throw new Error('非法路径不应触达内核')
  }, projectRoot)
  return badCall({ output: '../evil.html' }).then(badOutcome => {
    assert.equal(badOutcome.isError, true)
    assert.match(badOutcome.content[0].text, /越界|非法/)
  })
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

console.log(`\n${passed} passed`)
