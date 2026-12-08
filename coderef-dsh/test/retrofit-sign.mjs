/**
 * 专项改造的签字工具。
 *
 * 这个工具存在的理由很具体：系统每轮说「等你点头」，但**没有路能点头**——
 * 用户照做不了，侧栏就永远停在 2/4。所以测的重点是：
 *   - 没名字一律拒（不能让 AI 代签）
 *   - preview 不产生副作用（看了不等于签了）
 *   - 一次只推进一步（不连签）
 *   - 没有待签内容时如实说「没有」，不编一条让人签
 */
import assert from 'node:assert/strict'

import { buildRetrofitSignTool } from '../src/tools/declarations/retrofit-sign.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个最小可用的链替身：状态可改，record 记账。 */
function fakeChain(initial) {
  const state = { ...initial }
  const recorded = []
  return {
    recorded,
    signingDraft: () => {
      const pending = Array.isArray(state.pending) ? state.pending : []
      const waiting = pending[0]
      if (!waiting) return null
      return { stage: String(waiting.stage ?? ''), evidence: { ...(waiting.evidence ?? {}), confirmedBy: '' } }
    },
    status: () => state,
    record: (stage, evidence) => {
      recorded.push({ stage, evidence })
      // 模拟阶段机：有 confirmedBy 才推进
      if (typeof evidence?.confirmedBy !== 'string' || evidence.confirmedBy.trim().length === 0) {
        return { ok: false, reason: '必须有 confirmedBy' }
      }
      state.stepsCompleted = (state.stepsCompleted ?? 0) + 1
      state.pending = []
      return { ok: true }
    },
  }
}

const pendingState = {
  stepsCompleted: 2,
  stepsTotal: 4,
  complete: false,
  pending: [{ stage: 'derive', evidence: { what: '这项目该这样', note: '理由在这里' } }],
}

await check('没有待签内容时如实说「没有」，不编一条', async () => {
  const tool = buildRetrofitSignTool({ retrofitChain: fakeChain({ stepsCompleted: 0, stepsTotal: 4, complete: false, pending: [] }) })
  const r = await tool.execute({ mode: 'preview' })
  assert.match(r.report, /没有待签/)
})

await check('preview 能看到「我要签的是什么」', async () => {
  const tool = buildRetrofitSignTool({ retrofitChain: fakeChain(pendingState) })
  const r = await tool.execute({ mode: 'preview' })
  assert.match(r.report, /等你签/)
  assert.match(r.report, /这项目该这样/)
  assert.match(r.report, /理由在这里/)
})

await check('preview 不产生副作用（看了不等于签了）', async () => {
  const chain = fakeChain(pendingState)
  const tool = buildRetrofitSignTool({ retrofitChain: chain })
  await tool.execute({ mode: 'preview' })
  assert.equal(chain.recorded.length, 0, 'preview 不能写任何东西')
})

await check('不填 confirmedBy 一律拒（AI 不能代签）', async () => {
  const chain = fakeChain(pendingState)
  const tool = buildRetrofitSignTool({ retrofitChain: chain })
  const r = await tool.execute({ mode: 'sign' })
  assert.match(r.report, /必须填 confirmedBy/)
  assert.equal(chain.recorded.length, 0, '被拒时不能留下任何记录')
})

await check('名字全是空格也算没填', async () => {
  const tool = buildRetrofitSignTool({ retrofitChain: fakeChain(pendingState) })
  const r = await tool.execute({ mode: 'sign', confirmedBy: '   ' })
  assert.match(r.report, /必须填 confirmedBy/)
})

await check('填了名字才真的签下去，并说明签完到哪一步', async () => {
  const chain = fakeChain(pendingState)
  const tool = buildRetrofitSignTool({ retrofitChain: chain })
  const r = await tool.execute({ mode: 'sign', confirmedBy: '张三' })
  assert.match(r.report, /已签/)
  assert.match(r.report, /张三/)
  assert.equal(chain.recorded.length, 1)
  assert.equal(chain.recorded[0].evidence.confirmedBy, '张三')
})

await check('默认模式是 preview（防止误触就把字签了）', async () => {
  const chain = fakeChain(pendingState)
  const tool = buildRetrofitSignTool({ retrofitChain: chain })
  const r = await tool.execute({})
  assert.match(r.report, /等你签/, '默认应该只预览')
  assert.equal(chain.recorded.length, 0, '预览不能留下任何记录')
})

await check('链已走完时说不必再签', async () => {
  const tool = buildRetrofitSignTool({ retrofitChain: fakeChain({ stepsCompleted: 4, stepsTotal: 4, complete: true, pending: [] }) })
  const r = await tool.execute({ mode: 'sign', confirmedBy: '张三' })
  assert.match(r.report, /已经走完/)
})

await check('签名落盘：签完立刻 save，重启不丢', async () => {
  const chain = fakeChain(pendingState)
  const saves = []
  const tool = buildRetrofitSignTool({ retrofitChain: chain, journal: { save: (session, state) => saves.push(state) } })
  await tool.execute({ mode: 'sign', confirmedBy: '张三' })
  assert.equal(saves.length, 1, '签完必须落盘一次')
})

await check('落盘失败不影响签字本身（不能因为写不进去就说没签成）', async () => {
  const chain = fakeChain(pendingState)
  const tool = buildRetrofitSignTool({
    retrofitChain: chain,
    journal: { save: () => { throw new Error('disk full') } },
  })
  const r = await tool.execute({ mode: 'sign', confirmedBy: '张三' })
  assert.match(r.report, /已签/, '签字已生效，落盘失败是另一回事')
})

await check('工具是宿主侧工具，名字与描述都不暗示它能改代码', async () => {
  const tool = buildRetrofitSignTool({ retrofitChain: fakeChain(pendingState) })
  assert.equal(tool.name, 'coderef_retrofit_sign')
  assert.doesNotMatch(tool.description, /修改代码|写入文件|执行命令/)
})

console.log(`\n  ${passed} checks passed`)
