/**
 * R6：落盘与指纹（同输入同字节 / 原子写 / 路径守卫 / 不重复写）。
 */
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { renderBoardPage } from '../src/canvas/render.js'
import { fingerprintOf, stableJson, writeCanvas } from '../src/canvas/write.js'
import { fixtureFlowVerify, fixtureSemantics, fixtureTargetArch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-write-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const canvasDir = join(root, '.coderef', 'canvas')

const model = gridLayout(assembleModel({
  mode: 'declared',
  arch: fixtureTargetArch(),
  semantics: fixtureSemantics(),
  flowVerify: fixtureFlowVerify(),
  replayInput: { entry: 'e', steps: ['a'] },
  projectRoot: root,
}))

const write = () => writeCanvas({ canvasDir, output: 'boards.html', model, render: renderBoardPage, renderExtra: { flowText: 'x' } })

console.log('\n# R6 write：确定性 / 原子写 / 守卫')

check('1. HTML 与 boards.json 都写到 .coderef/canvas/，路径在目录内', () => {
  const result = write()
  assert.equal(result.ok, true)
  assert.equal(result.htmlPath, join(canvasDir, 'boards.html'))
  assert.equal(result.jsonPath, join(canvasDir, 'boards.json'))
  assert.equal(existsSync(result.htmlPath), true)
  assert.equal(existsSync(result.jsonPath), true)
})

check('2. 指纹随内容变；同内容再写不重写（mtime 不动）', () => {
  const first = write()
  const second = write()
  assert.equal(second.fingerprint, first.fingerprint)
  assert.equal(second.written, false, '内容一样就不该重写文件')
  const changed = { ...model, title: `${model.title}（改）` }
  const third = writeCanvas({ canvasDir, output: 'boards.html', model: changed, render: renderBoardPage })
  assert.notEqual(third.fingerprint, first.fingerprint)
  assert.equal(third.written, true)
})

check('3. 同一份模型连写两次 → 字节完全一致（确定性）', () => {
  const text = stableJson(model)
  assert.equal(text, stableJson(model))
  assert.equal(Buffer.byteLength(text, 'utf8') > 0, true)
  assert.match(text, /\n$/, '确定性 JSON 以换行结尾')
  assert.equal(fingerprintOf(text), fingerprintOf(stableJson(model)))
})

check('4. 不留下 .tmp 半截文件（原子写）', () => {
  const files = readdirSync(canvasDir)
  assert.equal(files.some(name => name.includes('.tmp-')), false, `目录里不该有临时文件：${files.join(',')}`)
})

check('5. 越界输出名被拒（../、绝对路径、子目录、非 .html）', () => {
  for (const bad of ['../evil.html', '/tmp/evil.html', 'sub/evil.html', 'evil.js']) {
    assert.throws(() => writeCanvas({ canvasDir, output: bad, model, render: renderBoardPage }), /越界|非法/, `应拒绝 ${bad}`)
  }
  assert.equal(existsSync(join(root, 'evil.html')), false)
})

check('6. 写出来的 HTML 带指纹注释，能对回 boards.json 的内容', () => {
  write()
  const html = readFileSync(join(canvasDir, 'boards.html'), 'utf8')
  const json = readFileSync(join(canvasDir, 'boards.json'), 'utf8')
  const fingerprint = fingerprintOf(json)
  assert.match(html, new RegExp(`coderef-canvas:${fingerprint}`))
})

check('7. .coderef/canvas 软链到项目外 → 写盘前拒绝，项目外不落任何文件', () => {
  const realRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-link-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'coderef-canvas-link-out-'))
  try {
    mkdirSync(join(realRoot, '.coderef'), { recursive: true })
    const linkedCanvas = join(realRoot, '.coderef', 'canvas')
    let linked = false
    try {
      symlinkSync(outside, linkedCanvas, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch (error) {
      console.log(`    （符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
    }
    if (linked) {
      const result = writeCanvas({
        canvasDir: linkedCanvas,
        output: 'boards.html',
        model,
        render: renderBoardPage,
      })
      assert.equal(result.ok, false)
      assert.match(result.reason, /项目根|软链/)
      assert.match(result.reason, /\.coderef\/canvas/)
      assert.equal(existsSync(join(outside, 'boards.html')), false, '项目外不得落盘')
      assert.equal(existsSync(join(outside, 'boards.json')), false, '项目外不得落盘')
    }
  } finally {
    rmSync(realRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

check('8. .coderef 软链到项目外 → mkdir 之前就拒绝，项目外不建出 canvas/', () => {
  const realRoot = mkdtempSync(join(tmpdir(), 'coderef-coderef-link-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'coderef-coderef-link-out-'))
  try {
    let linked = false
    try {
      symlinkSync(outside, join(realRoot, '.coderef'), process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch (error) {
      console.log(`    （符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
    }
    if (linked) {
      const result = writeCanvas({
        canvasDir: join(realRoot, '.coderef', 'canvas'),
        output: 'boards.html',
        model,
        render: renderBoardPage,
      })
      assert.equal(result.ok, false)
      assert.match(result.reason, /项目根|软链/)
      // 关键：不是「建完再发现越界」——项目外连空 canvas/ 都不能留下。
      assert.equal(existsSync(join(outside, 'canvas')), false, '不得在项目外建出 canvas/')
      assert.equal(existsSync(join(outside, 'boards.html')), false)
      assert.equal(existsSync(join(outside, 'boards.json')), false)
    }
  } finally {
    rmSync(realRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

check('9. 目标文件是软链 → 原子 rename 只替换链接本身，不写穿到项目外', () => {
  const realRoot = mkdtempSync(join(tmpdir(), 'coderef-file-link-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'coderef-file-link-out-'))
  try {
    const dir = join(realRoot, '.coderef', 'canvas')
    mkdirSync(dir, { recursive: true })
    const outsideFile = join(outside, 'victim.json')
    writeFileSync(outsideFile, 'ORIGINAL\n', 'utf8')
    let linked = false
    try {
      symlinkSync(outsideFile, join(dir, 'boards.json'), 'file')
      linked = true
    } catch (error) {
      console.log(`    （文件符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
    }
    if (linked) {
      const result = writeCanvas({ canvasDir: dir, output: 'boards.html', model, render: renderBoardPage })
      assert.equal(result.ok, true, result.reason)
      assert.equal(readFileSync(outsideFile, 'utf8'), 'ORIGINAL\n', '项目外目标文件不得被改写')
      assert.equal(lstatSync(join(dir, 'boards.json')).isSymbolicLink(), false, '软链应被真实文件替换')
      assert.equal(readFileSync(join(dir, 'boards.json'), 'utf8'), stableJson(model))
    }
  } finally {
    rmSync(realRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

console.log(`\n${passed} checks passed`)
