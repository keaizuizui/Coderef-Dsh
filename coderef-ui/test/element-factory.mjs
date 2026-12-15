/**
 * React 元素工厂：宿主 createElement 优先，测试环境退回描述符。
 *
 * 这条守的是一个真 GUI 上出现过的事故：卡片层手搓 `$$typeof: react.element`
 * 的描述符，而 dsh 0.3 的宿主 React 19 只认 `react.transitional.element`，
 * 结果整个工具卡被当成普通对象，控制台只留 slot entry crashed（React #525），
 * 界面上什么都不显示。注入工厂后元素由宿主的 React 生成，版本形状自然一致。
 */
import assert from 'node:assert/strict'

import { h, setElementFactory } from '../src/client/cards.js'

let passed = 0
const failures = []

function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
  }
}

console.log('\n# 元素工厂')
{
  check('默认（无宿主）退回描述符，node 侧可直接 import', () => {
    setElementFactory(null)
    const element = h('div', { className: 'x' }, 'hi')
    assert.equal(element.$$typeof, Symbol.for('react.element'))
    assert.equal(element.type, 'div')
    assert.equal(element.props.className, 'x')
    assert.equal(element.props.children, 'hi')
  })

  check('注入宿主 createElement 后，元素由宿主生成', () => {
    const calls = []
    setElementFactory((type, props, ...children) => {
      calls.push({ type, props, children })
      return { delegated: true }
    })
    const element = h('span', { id: 'a' }, 'x', 'y')
    assert.deepEqual(element, { delegated: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].type, 'span')
    assert.deepEqual(calls[0].children, ['x', 'y'])
  })

  check('无 children 时也走宿主工厂（避免多传一个 undefined 子节点）', () => {
    const calls = []
    setElementFactory((type, props, ...children) => {
      calls.push({ type, props, children })
      return null
    })
    h('div', null)
    assert.equal(calls[0].children.length, 0)
    setElementFactory(null)
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
