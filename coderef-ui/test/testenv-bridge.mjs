/**
 * 测试环境桥的验证。
 *
 * 背景：env 插件是一个包带两半，node 半的配对表挂在 `/plugin/test-env/marks`。
 * 项目助理不复制它的组件，而是消费同一份权威数据。本测试锁住三件事：
 * 路由读不到时不许伪装成「没配对」、配对表只认字符串路径、当前会话归属判定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { fetchMarks, envOf, pairedCount, TEST_ENV_ROUTE, __resetTestEnvRoute } from '../src/client/testenv-bridge.js'

const okFetch = body => async () => ({ ok: true, async json() { return body } })
const failFetch = () => async () => ({ ok: false, async json() { return {} } })
const throwFetch = () => async () => { throw new Error('network down') }

test('路由前缀与 env 插件一致', () => {
  assert.equal(TEST_ENV_ROUTE, '/plugin/test-env')
})

test('正常配对表：只保留字符串路径', async () => {
  const result = await fetchMarks(okFetch({
    marks: { 's-1': 'D:/CodeRef-Dsh-test', 's-2': '', 's-3': null, 's-4': 42 },
  }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.marks, { 's-1': 'D:/CodeRef-Dsh-test' })
})

test('路由 404：ok=false 且不编造配对', async () => {
  const result = await fetchMarks(failFetch())
  assert.equal(result.ok, false)
  assert.deepEqual(result.marks, {})
})

test('路由 404 标记 missing：调用方据此停止轮询，不刷屏', async () => {
  const result = await fetchMarks(async () => ({ ok: false, status: 404, async json() { return {} } }))
  assert.equal(result.ok, false)
  assert.equal(result.missing, true, '404 必须标记 missing，否则会每 60 秒撞一次并刷 console')
})

test('404 之后不再发请求：路由不存在是结论，不是待重试的故障', async () => {
  __resetTestEnvRoute()
  let calls = 0
  const fetch404 = async () => { calls += 1; return { ok: false, status: 404, async json() { return {} } } }
  await fetchMarks(fetch404)
  await fetchMarks(fetch404)
  await fetchMarks(fetch404)
  assert.equal(calls, 1, `404 后仍在发请求（${calls} 次），真 GUI 上会刷屏 console`)
  __resetTestEnvRoute()
})

test('非 404 的失败不标 missing：那可能是临时故障，还要重试', async () => {
  const result = await fetchMarks(async () => ({ ok: false, status: 500, async json() { return {} } }))
  assert.equal(result.ok, false)
  assert.notEqual(result.missing, true)
})

test('网络异常：不抛、ok=false', async () => {
  const result = await fetchMarks(throwFetch())
  assert.equal(result.ok, false)
  assert.deepEqual(result.marks, {})
})

test('没有 fetch 可用时也不抛', async () => {
  const result = await fetchMarks(null)
  assert.equal(result.ok, false)
})

test('marks 字段不是对象时按空表处理（但仍算读到了）', async () => {
  const result = await fetchMarks(okFetch({ marks: [] }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.marks, {})
})

test('当前会话在测试端：给出目录', () => {
  const env = envOf({ 's-1': 'D:/CodeRef-Dsh-test' }, 's-1')
  assert.equal(env.kind, 'test')
  assert.equal(env.directory, 'D:/CodeRef-Dsh-test')
})

test('当前会话不在表里：判开发端', () => {
  const env = envOf({ 's-1': 'D:/CodeRef-Dsh-test' }, 's-2')
  assert.equal(env.kind, 'dev')
  assert.equal(env.directory, '')
})

test('配对表缺失：判 unknown，不猜成开发端', () => {
  assert.equal(envOf(null, 's-1').kind, 'unknown')
})

test('配对端计数按目录去重', () => {
  assert.equal(pairedCount({
    's-1': 'D:/A-test',
    's-2': 'D:/A-test',
    's-3': 'D:/B-test',
    's-4': '',
  }), 2)
  assert.equal(pairedCount(null), 0)
})

// ── 侧栏环境行：权威源优先，读不到要明说 ─────────────────────
import { buildEnvLine } from '../src/client/testenv-bridge.js'

test('配对表可用且在测试端：显示目录', () => {
  const line = buildEnvLine({ ok: true, marks: { s1: 'D:/T-test' } }, null, 's1')
  assert.equal(line, '测试空间 D:/T-test')
})

test('配对表可用但本会话不在表里：显示开发空间与配对数', () => {
  const line = buildEnvLine({ ok: true, marks: { s1: 'D:/T-test' } }, null, 's2')
  assert.match(line, /开发空间/)
  assert.match(line, /已配对 1 个测试端/)
})

test('配对表可用但未配对：明说未配对', () => {
  const line = buildEnvLine({ ok: true, marks: {} }, null, 's1')
  assert.match(line, /未配对/)
})

test('配对表读不到：回退注入并标注读不到', () => {
  const line = buildEnvLine({ ok: false, marks: {} }, { environment: '开发空间 D:/CodeRef-Dsh' }, 's1')
  assert.match(line, /开发空间/)
  assert.match(line, /配对表读不到/)
})

test('两者都没有：空串，不编造环境', () => {
  assert.equal(buildEnvLine(null, null, 's1'), '')
})

test('并发读表只发一次请求（面板多会话同时挂载）', async () => {
  __resetTestEnvRoute()
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetchImpl = async () => {
    calls += 1
    await gate
    return { ok: false, status: 404 }
  }
  const pending = [fetchMarks(fetchImpl), fetchMarks(fetchImpl), fetchMarks(fetchImpl)]
  release()
  const results = await Promise.all(pending)
  assert.equal(calls, 1, '三个并发调用只应发出一次请求')
  assert.equal(results.every(result => result.missing === true), true)
})
