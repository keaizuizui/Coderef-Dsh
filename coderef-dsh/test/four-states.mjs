/**
 * 四态常驻纯渲染测试。
 *
 * 重点不是「能渲染」，而是「不撒谎」：
 * 没数据必须说无法判断，空结论必须说暂无，过期必须标注。
 */
import assert from 'node:assert/strict'

import { STATE_KEYS, STATE_LABELS, renderFourStates } from '../src/context/four-states.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

check('四态全缺：四行齐全且全标无法判断', () => {
  const lines = renderFourStates().split('\n')
  assert.equal(lines.length, 4)
  assert.ok(lines.every((line) => line.includes('无法判断')))
})

check('状态映射 ok / attention / not_applicable / unknown', () => {
  const lines = renderFourStates({
    audit: { status: 'ok', summary: '扫描完成' },
    report: { status: 'attention', summary: '有内容待确认' },
    governance: { status: 'not_applicable', summary: '本轮范围外' },
    innovation: { status: 'unknown', summary: '暂无数据' },
  }).split('\n')
  assert.ok(lines[0].includes('正常'))
  assert.ok(lines[1].includes('注意'))
  assert.ok(lines[2].includes('不适用'))
  assert.ok(lines[3].includes('无法判断'))
})

check('summary 为空时写「暂无可展示结论」', () => {
  const line = renderFourStates({ audit: { status: 'ok', summary: '' } }).split('\n')[0]
  assert.ok(line.includes('暂无可展示结论'))
})

check('unknown 绝不写成「无问题」', () => {
  const out = renderFourStates({
    audit: { status: 'unknown', summary: '' },
    report: { status: 'unknown', summary: '未取到数据' },
  })
  assert.ok(!out.includes('无问题'))
  assert.ok(out.includes('无法判断：暂无可展示结论'))
  assert.ok(out.includes('无法判断：未取到数据'))
})

check('fresh:false 带「数据可能过期」', () => {
  const line = renderFourStates({
    audit: { status: 'ok', summary: '扫描完成', fresh: false },
  }).split('\n')[0]
  assert.ok(line.endsWith('（数据可能过期）'))
})

check('fresh:true 不带过期提示', () => {
  const line = renderFourStates({
    audit: { status: 'ok', summary: '扫描完成', fresh: true },
  }).split('\n')[0]
  assert.ok(!line.includes('数据可能过期'))
})

check('顺序固定 audit → report → governance → innovation', () => {
  const lines = renderFourStates({
    audit: {}, report: {}, governance: {}, innovation: {},
  }).split('\n')
  assert.deepEqual(
    lines.map((line) => line.split('｜')[0]),
    STATE_KEYS.map((key) => STATE_LABELS[key])
  )
})

check('输出不含 envelope / freshness / claim_type 等技术字段名', () => {
  const out = renderFourStates({
    audit: {
      status: 'ok',
      summary: '扫描完成',
      envelope: { claim_type: 'derived' },
      freshness: 'stale',
      claim_type: 'observed',
    },
    report: { status: 'ok', summary: '报告就绪' },
  })
  assert.ok(!/envelope|freshness|claim_type/.test(out))
})

check('输入无数字时输出不产生数字', () => {
  const out = renderFourStates({
    audit: { status: 'ok', summary: '扫描完成', detail: '覆盖全部入口', fresh: false },
    report: { status: 'attention', summary: '待人工确认' },
    governance: { status: 'unknown', summary: '' },
    innovation: { status: 'not_applicable', summary: '本轮不涉及' },
  })
  assert.ok(!/\d/.test(out), out)
})

check('长 detail 被截断到 60 字以内', () => {
  const line = renderFourStates({
    audit: { status: 'ok', summary: '扫描完成', detail: '长'.repeat(100) },
  }).split('\n')[0]
  const match = line.match(/（([^（）]*)）/)
  assert.ok(match)
  assert.ok(Array.from(match[1]).length <= 60)
  assert.ok(match[1].endsWith('…'))
})

check('输出是字符串且每行非空', () => {
  const out = renderFourStates({ audit: { status: 'ok', summary: '扫描完成' } })
  assert.equal(typeof out, 'string')
  const lines = out.split('\n')
  assert.equal(lines.length, 4)
  assert.ok(lines.every((line) => line.trim().length > 0))
})

check('非法输入不崩溃，按 unknown 处理', () => {
  const out = renderFourStates(null)
  assert.equal(out.split('\n').length, 4)
  assert.ok(out.includes('无法判断'))

  const weird = renderFourStates({
    audit: null,
    report: { status: 'toString', summary: 123 },
    governance: { status: 'constructor', summary: [] },
    innovation: 'not an object',
  })
  assert.equal(weird.split('\n').length, 4)
  assert.ok(weird.includes('暂无可展示结论'))
})

check('STATE_KEYS / STATE_LABELS 冻结且内容正确', () => {
  assert.ok(Object.isFrozen(STATE_KEYS))
  assert.ok(Object.isFrozen(STATE_LABELS))
  assert.deepEqual([...STATE_KEYS], ['audit', 'report', 'governance', 'innovation'])
  assert.equal(STATE_LABELS.governance, '屎山治理')
})

console.log(`\n  ${passed} checks passed`)
