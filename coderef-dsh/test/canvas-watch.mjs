/**
 * 画布目录监听：只对「真实画布变化」发事件。
 *
 * 锁三件事：
 *   1. 签名只算直接 `.html` 的 name/mtime/size——boards.json、.proposals、
 *      `.tmp-*` 的写入不改变签名，避免"刷新自身触发刷新"；
 *   2. `fs.watch` 的连发事件被 debounce + 签名比较收敛成一次通知；
 *   3. 目录还不存在时沿项目根退化监听，画布目录出现后能自动换挂。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canvasSignature, createCanvasWatcher } from '../src/canvas/watch.js'
import { createCanvasWatchHub } from '../src/canvas/watch-hub.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await delay(50)
  }
  return predicate()
}

const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-watch-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const canvasDir = join(root, '.coderef', 'canvas')
mkdirSync(canvasDir, { recursive: true })

console.log('\n# 画布监听：签名 / 去抖 / 无关写入不触发')

await check('1. 签名只含直接 .html 的 name+mtime+size；无关文件不参与', () => {
  const base = canvasSignature({ projectRoot: root })
  writeFileSync(join(canvasDir, 'boards.json'), '{}')
  writeFileSync(join(canvasDir, 'notes.txt'), 'x')
  assert.equal(canvasSignature({ projectRoot: root }), base, 'json/txt 不改变签名')
  writeFileSync(join(canvasDir, 'a.html'), '<html></html>')
  const withHtml = canvasSignature({ projectRoot: root })
  assert.notEqual(withHtml, base)
  utimesSync(join(canvasDir, 'a.html'), new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T10:00:00Z'))
  assert.notEqual(canvasSignature({ projectRoot: root }), withHtml, 'mtime 变化必须体现在签名里')
})

await check('2. 新画布落盘 → 只通知一次；boards.json 写入不通知', async () => {
  const events = []
  const watcher = createCanvasWatcher({ projectRoot: root, debounceMs: 80 })
  watcher.start()
  const off = watcher.subscribe(event => events.push(event))
  await delay(100)

  writeFileSync(join(canvasDir, 'boards.json'), '{"changed":true}')
  writeFileSync(join(canvasDir, 'a.html.tmp-123'), 'partial')
  await delay(350)
  assert.equal(events.length, 0, `无关写入不得触发刷新，实际：${JSON.stringify(events)}`)

  writeFileSync(join(canvasDir, 'fresh.html'), '<html>fresh</html>')
  const arrived = await waitFor(() => events.length >= 1)
  assert.equal(arrived, true, '新画布应触发一次通知')
  await delay(300)
  assert.equal(events.length, 1, `一次落盘只通知一次（去抖），实际 ${events.length}`)
  assert.equal(watcher.revision(), 1)

  off()
  watcher.close()
})

await check('3. 画布目录一开始不存在：先盯项目根，目录出现后能收到通知', async () => {
  const laterRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-watch-later-'))
  process.on('exit', () => rmSync(laterRoot, { recursive: true, force: true }))
  const events = []
  const watcher = createCanvasWatcher({ projectRoot: laterRoot, debounceMs: 60 })
  watcher.start()
  watcher.subscribe(event => events.push(event))
  assert.equal(canvasSignature({ projectRoot: laterRoot }), 'missing')

  mkdirSync(join(laterRoot, '.coderef', 'canvas'), { recursive: true })
  writeFileSync(join(laterRoot, '.coderef', 'canvas', 'late.html'), '<html>late</html>')
  const arrived = await waitFor(() => events.length >= 1)
  assert.equal(arrived, true, '目录后建也要能收到通知')
  watcher.close()
})

await check('4. hub 按根复用并在最后一个订阅者退出后关闭', async () => {
  const hub = createCanvasWatchHub({ log: { debug() {}, warn() {} } })
  const seen = []
  const offA = hub.subscribe(root, event => seen.push(event))
  const offB = hub.subscribe(root, event => seen.push(event))
  await delay(100)
  writeFileSync(join(canvasDir, 'hub.html'), '<html>hub</html>')
  await waitFor(() => seen.length >= 2)
  assert.ok(seen.length >= 2, `两个订阅者都应收到，实际 ${seen.length}`)
  offA()
  offB()
  // 关闭后不再有新的监听：再次写文件不应抛错，也不应有事件。
  const count = seen.length
  writeFileSync(join(canvasDir, 'after-close.html'), '<html>after</html>')
  await delay(250)
  assert.equal(seen.length, count)
  hub.close()
})

console.log(`\n${passed} checks passed`)
