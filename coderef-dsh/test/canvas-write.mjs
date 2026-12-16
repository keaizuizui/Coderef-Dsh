/**
 * R6：落盘与指纹（同输入同字节 / 原子写 / 路径守卫 / 不重复写）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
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

console.log(`\n${passed} checks passed`)
