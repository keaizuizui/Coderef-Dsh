/**
 * 卡片快照写入必须发生在 effect 里，不能发生在渲染期。
 *
 * 事故形态：卡片是在 React 渲染中调用的；渲染期 publish → 通知订阅者 →
 * 侧栏重渲染 → 再渲染卡片 → 再 publish，形成闭环（真 GUI 上表现为 OOM /
 * cannot update during render）。旧实现用 queueMicrotask 挪出同步栈，但写
 * 仍由渲染触发；这里断言渲染本身不产生任何写入。
 */
import assert from 'node:assert/strict'

import { MetricsCard, setCardHooks, setElementFactory } from '../src/client/cards.js'
import { snapshotFor, __reset } from '../src/client/store.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const identityT = key => key

function propsFor(text, sessionId = 's-effect') {
  return {
    sessionId,
    phase: 'result',
    block: { content: [{ type: 'text', text }], isError: false },
    t: identityT,
  }
}

setElementFactory(null)
__reset()

console.log('\n# 渲染期不写 store')

{
  const effects = []
  setCardHooks({ useEffect: (fn, deps) => effects.push({ fn, deps }) })
  MetricsCard(propsFor('度量结果正文'))
  check('渲染只登记 effect，不直接写快照', () => {
    assert.equal(effects.length, 1, '每张卡片渲染时登记一次 effect')
    assert.equal(snapshotFor('s-effect').metrics, null)
  })
}

{
  // 旧实现把写入排进微任务；等一轮微任务后仍为空，才说明渲染期真的没写。
  await Promise.resolve()
  check('等一轮微任务后快照仍为空（不是 queueMicrotask 假修复）', () => {
    assert.equal(snapshotFor('s-effect').metrics, null)
  })
}

console.log('\n# effect 执行后才写，且带依赖')

{
  const effects = []
  setCardHooks({ useEffect: (fn, deps) => effects.push({ fn, deps }) })
  MetricsCard(propsFor('度量结果正文'))
  effects[0].fn()
  check('effect 执行后快照写入', () => {
    const metrics = snapshotFor('s-effect').metrics
    assert.equal(metrics.text, '度量结果正文')
    assert.equal(metrics.isError, false)
    assert.equal(metrics.state, 'ok')
  })
  check('依赖里含文本/错误态/session，文本变化会重发', () => {
    assert.deepEqual(effects[0].deps, ['s-effect', 'metrics', '度量结果正文', false, 'ok'])
  })
}

{
  __reset()
  const effects = []
  setCardHooks({ useEffect: (fn, deps) => effects.push({ fn, deps }) })
  const props = { sessionId: undefined, phase: 'result', block: { content: [], isError: false }, t: identityT }
  MetricsCard(props)
  check('没有 sessionId 时 effect 不写任何桶', () => {
    effects[0].fn()
    assert.equal(snapshotFor('s-effect').metrics, null)
  })
}

{
  __reset()
  setCardHooks(null)
  MetricsCard(propsFor('无 hooks 环境'))
  check('未注入 hooks（node 测试/描述符模式）时只渲染、不写 store', () => {
    assert.equal(snapshotFor('s-effect').metrics, null)
  })
}

console.log(`\n${passed} checks passed`)
