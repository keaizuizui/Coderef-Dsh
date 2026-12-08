/**
 * 四态注入解析与落库的验证。
 *
 * 背景：Host 的 resident 走 backend.call，不经过工具通道，所以它的结论
 * 永远不会以 tool/result 出现。但 pre-step 注入是一条真实的 user 消息
 * （source.kind='coderef-intent'），侧栏订阅事件流就能拿到——本测试锁住
 * 「这条通路真的能解析出四态」，以及「注入不是用户说的话，不能进观察」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseInjection } from '../src/client/observer.js'
import { publishStates, snapshotFor, __reset } from '../src/client/store.js'

/** 实测的真实注入文本形状（顺序即 Host 的拼装顺序）。 */
const REAL_INJECTION = [
  '当前环境：开发空间 D:\CodeRef-Dsh',
  '[常驻] 深检通过：未发现变更退化',
  '[coderef-dsh · 项目意图]',
  '未找到意图目录 intent：当前没有任何已确认意图，不要假设存在约束。',
  '探查链：未闭环（0/7 步）；当前停在「probe-trigger」',
  '资产链：未登记设计',
  '常驻审计｜正常：深检通过：未发现变更退化',
  '人话报告｜注意：审计 103 文件，高危 4 / 中危 15 / 低危 1',
  '屎山治理｜不适用：治理阶段机未开启',
  '创新传播｜无法判断：尚未分析设计传播',
  '专项改造：未闭环（0/4 步）',
  '意图守卫：尚无人类意图，无从盘查',
  '报告高危：命令注入（collector.js）；硬编码凭据（index.js）',
  String.raw`报告页：D:\CodeRef-Dsh\mods\coderef-dsh\.coderef\report\plain\index.html`,
  '测试端报告：审计 22 文件，高危 1 / 中危 0 / 低危 1（数据 2026-11-26 14:37:31）',
].join('\n')

test('解析真实注入文本：四态齐全', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.ok(states)
  assert.equal(states.audit, '正常：深检通过：未发现变更退化')
  assert.equal(states.report, '注意：审计 103 文件，高危 4 / 中危 15 / 低危 1')
  assert.equal(states.governance, '不适用：治理阶段机未开启')
  assert.equal(states.innovation, '无法判断：尚未分析设计传播')
})

test('解析真实注入文本：流程与意图', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.equal(states.probe, '未闭环（0/7 步）；当前停在「probe-trigger」')
  assert.equal(states.asset, '未登记设计')
  assert.equal(states.retrofit, '未闭环（0/4 步）')
  assert.equal(states.intentGuard, '尚无人类意图，无从盘查')
  assert.equal(states.resident, '深检通过：未发现变更退化')
})

test('环境标记单独成字段', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.match(states.environment, /开发空间/)
})

test('测试端数据带来源与时间，不与开发端混同', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.match(states.peer, /审计 22 文件/)
  assert.match(states.peer, /2026-11-26/)
})

test('非注入文本不误判', () => {
  assert.equal(parseInjection('随便一句话，没有任何前缀'), null)
  assert.equal(parseInjection(''), null)
  assert.equal(parseInjection(null), null)
})

test('「无法判断」原样保留，不被美化成「正常」', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.match(states.innovation, /无法判断/)
  assert.doesNotMatch(states.innovation, /正常|无问题/)
})

test('落库后侧栏能读到 states', () => {
  __reset()
  publishStates('s-test', { audit: '正常：无退化', report: '注意：高危 4' })
  const snap = snapshotFor('s-test')
  assert.ok(snap.states)
  assert.equal(snap.states.audit, '正常：无退化')
  assert.equal(snap.states.report, '注意：高危 4')
  assert.equal(typeof snap.states.at, 'number')
})

test('非法入参不破坏既有快照', () => {
  __reset()
  publishStates('s-test', { audit: '正常' })
  publishStates('s-test', null)
  publishStates('', { audit: 'x' })
  const snap = snapshotFor('s-test')
  assert.equal(snap.states.audit, '正常')
})


test('人话报告下钻字段：高危清单与报告页', () => {
  const states = parseInjection(REAL_INJECTION)
  assert.match(states.reportTop, /命令注入/)
  assert.match(states.reportTop, /硬编码凭据/)
  assert.match(states.reportPage, /plain[\\/]index\.html$/)
})
