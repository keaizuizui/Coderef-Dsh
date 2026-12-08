/**
 * 端到端：模拟 session.follow 事件流，验证 pre-step 注入能被侧栏接住。
 *
 * 这是「不建 Host→Client 桥」这条路线的核心证据：
 * Host 每轮把四态拼成一条 user 消息注入，这条消息带着 source.kind='coderef-intent'；
 * Client 订阅会话事件流，就能把它解析成侧栏状态——不需要工具被调用。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { observe } from '../src/client/observer.js'
import { snapshotFor, __reset, publishStates } from '../src/client/store.js'

/** 实测的注入文本（与 Host renderDigest + readSkill 的拼装一致）。 */
const INJECTION_TEXT = [
  '[常驻] 深检发现 1 条退化（high 1）',
  '[coderef-dsh · 项目意图]',
  'L0-0001 决策 coderef-dsh 不提供 MCP 出口 — 本仓库不得出现 MCP transport。',
  '探查链：未闭环（3/7 步）；当前停在「probe-verify」',
  '资产链：当前「asset-review」；已登记 2 项',
  '常驻审计｜注意：深检发现 1 条退化（high 1）',
  '人话报告｜注意：审计 103 文件，高危 4 / 中危 15 / 低危 1',
  '屎山治理｜无法判断：治理阶段机未开启',
  '创新传播｜无法判断：尚未分析设计传播',
  '专项改造：未闭环（0/4 步）',
  '意图守卫：2 条意图中 1 条缺证据',
].join('\n')

/** 造一条最小可用的 frame 流。 */
function fakeRemote(frames) {
  return {
    async follow(_request, _signal) {
      return (async function* () {
        for (const frame of frames) {
          yield { accept() {}, value: frame }
        }
      })()
    },
  }
}

/** 注入消息：role=user，但 source.kind 标记它不是用户说的话。 */
function injectionFrame() {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      time: Date.now(),
      data: {
        role: 'user',
        content: [{ type: 'text', text: INJECTION_TEXT }],
        source: { kind: 'coderef-intent', form: 'snapshot' },
      },
    },
  }
}

/** 用户真说的一句话（含「记住」，应进观察，不进四态）。 */
function userFrame() {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      time: Date.now(),
      data: { role: 'user', content: [{ type: 'text', text: '记住：以后都用 pnpm' }] },
    },
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 30))

test('注入消息 → 四态进侧栏，且不混进「你说的话」', async () => {
  __reset()
  const observations = []
  const states = []
  observe(
    fakeRemote([injectionFrame(), userFrame()]),
    's-e2e',
    entry => observations.push(entry),
    error => { throw error },
    // 真实装配里这一步是 publishStates(sessionId, states)，见 index.js。
    value => { states.push(value); publishStates('s-e2e', value) },
  )
  await flush()

  const snap = snapshotFor('s-e2e')
  assert.ok(snap.states, '侧栏应拿到 states')
  assert.equal(snap.states.audit, '注意：深检发现 1 条退化（high 1）')
  assert.equal(snap.states.report, '注意：审计 103 文件，高危 4 / 中危 15 / 低危 1')
  assert.equal(snap.states.probe, '未闭环（3/7 步）；当前停在「probe-verify」')
  assert.equal(snap.states.asset, '当前「asset-review」；已登记 2 项')
  assert.equal(snap.states.intentGuard, '2 条意图中 1 条缺证据')
  assert.equal(snap.states.resident, '深检发现 1 条退化（high 1）')

  // 注入整段不该被当成用户观察；只有「记住：以后都用 pnpm」该进观察。
  assert.equal(observations.length, 1)
  assert.match(observations[0].text, /以后都用 pnpm/)
  assert.equal(observations[0].role, 'you')
})

test('没有注入时，侧栏 states 保持为空（不编造）', async () => {
  __reset()
  observe(fakeRemote([userFrame()]), 's-empty', () => {}, () => {}, () => {})
  await flush()
  const snap = snapshotFor('s-empty')
  assert.equal(snap.states, null)
})
