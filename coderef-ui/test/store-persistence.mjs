/**
 * store.js 持久化/隔离测试。
 * 运行：node mods/coderef-ui/test/store-persistence.mjs
 */

import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  snapshotFor,
  subscribe,
  publish,
  clearSession,
  __reset,
} from '../src/client/store.js'

/** 内存版 localStorage，形状对齐浏览器。 */
function createStorage() {
  const map = new Map()
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(String(k), String(v)) },
    removeItem(k) { map.delete(k) },
    clear() { map.clear() },
    get length() { return map.size },
    key(i) { return [...map.keys()][i] ?? null },
  }
}

const KEY = (id) => `coderef-assistant/${id}`
let ls

beforeEach(() => {
  __reset()
  ls = createStorage()
  globalThis.localStorage = ls
})

afterEach(() => {
  delete globalThis.localStorage
})

test('1) publish 后 localStorage 有对应 key，JSON 可解析且带版本号', () => {
  publish('s1', 'metrics', { text: 'done', isError: false, state: 'ready' })

  const raw = ls.getItem(KEY('s1'))
  assert.ok(raw, '应写入 key')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.v, 1)
  assert.equal(parsed.metrics.text, 'done')
  assert.equal(parsed.metrics.state, 'ready')
  assert.equal(parsed.metrics.isError, false)
  assert.equal(typeof parsed.at, 'number')
})

test('2) 内存清空后 snapshotFor 能从 localStorage 水合回来', () => {
  publish('s2', 'memory', { text: 'memo-1', isError: false, state: 'ok' })
  __reset()

  const snap = snapshotFor('s2')
  assert.equal(snap.memory.text, 'memo-1')
  assert.equal(snap.memory.state, 'ok')
  // 水合后应进内存：同一引用
  assert.equal(snapshotFor('s2'), snap)
})

test('3) 两个 sessionId 的数据互不串', () => {
  publish('a', 'metrics', { text: 'A-data', isError: false, state: 'ok' })
  publish('b', 'gov', { text: 'B-data', isError: false, state: 'ok' })
  __reset()

  const a = snapshotFor('a')
  const b = snapshotFor('b')
  assert.equal(a.metrics.text, 'A-data')
  assert.equal(a.gov, null)
  assert.equal(b.gov.text, 'B-data')
  assert.equal(b.metrics, null)
  assert.equal(snapshotFor('c').metrics, null)
})

test('4) JSON 损坏 → 返回空快照、key 被删、不抛错', () => {
  ls.setItem(KEY('bad'), '{not-json')

  let snap
  assert.doesNotThrow(() => { snap = snapshotFor('bad') })
  assert.equal(snap.metrics, null)
  assert.equal(snap.gov, null)
  assert.equal(snap.memory, null)
  assert.equal(ls.getItem(KEY('bad')), null, '损坏记录应被删除')
})

test('5) localStorage.setItem 抛异常（quota）→ publish 不抛错，内存仍有数据', () => {
  ls.setItem = () => { throw new Error('QuotaExceededError') }

  assert.doesNotThrow(() => {
    publish('q', 'metrics', { text: 'still-here', isError: false, state: 'ok' })
  })
  const snap = snapshotFor('q')
  assert.equal(snap.metrics.text, 'still-here')
})

test('6) 超长 text（>32KB）→ 存储的是截断版且 truncated: true', () => {
  const big = 'x'.repeat(40 * 1024)
  publish('big', 'gov', { text: big, isError: false, state: 'ok' })

  const parsed = JSON.parse(ls.getItem(KEY('big')))
  assert.equal(parsed.gov.text.length, 32 * 1024)
  assert.equal(parsed.gov.truncated, true)

  // 内存快照同样截断，侧栏读到的就是这一份
  const snap = snapshotFor('big')
  assert.equal(snap.gov.text.length, 32 * 1024)
  assert.equal(snap.gov.truncated, true)
})

test('7) 版本不匹配 → 丢弃并删除 key', () => {
  ls.setItem(KEY('old'), JSON.stringify({ v: 0, metrics: { text: 'stale', state: 'ok' } }))

  const snap = snapshotFor('old')
  assert.equal(snap.metrics, null)
  assert.equal(ls.getItem(KEY('old')), null)
})

test('8) clearSession 同时清内存与持久化，并通知订阅者', () => {
  publish('c', 'metrics', { text: 'temp', isError: false, state: 'ok' })
  const seen = []
  const off = subscribe((id) => seen.push(id))

  clearSession('c')
  off()

  assert.equal(ls.getItem(KEY('c')), null)
  assert.equal(snapshotFor('c').metrics, null)
  assert.deepEqual(seen, ['c'])
})

test('9) 完全没有 localStorage → 纯内存模式正常工作', () => {
  delete globalThis.localStorage

  assert.doesNotThrow(() => {
    publish('mem', 'metrics', { text: 'offline', isError: false, state: 'ok' })
  })
  assert.equal(snapshotFor('mem').metrics.text, 'offline')
  assert.doesNotThrow(() => clearSession('mem'))
})
