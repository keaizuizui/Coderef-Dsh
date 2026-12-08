/**
 * 资产链入口（coderef_asset_chain）。
 *
 * 存在的理由：注入里说「哪些做法值得留下来，还没记下一条」，
 * 但原来没有工具能登记——话对、路断。
 *
 * 返回形状是 Host 要的 `{ report: 一段人话 }`，所以断言看**文本说了什么**，
 * 而不是看某个字段——这更贴近用户真正读到的东西。
 */
import assert from 'node:assert/strict'

import { buildAssetChainTool } from '../src/tools/declarations/asset-chain-tool.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 资产链替身：assess 按预设判定。 */
function fakeChain({ accepted = true, reason = '', registered = [] } = {}) {
  const calls = []
  return {
    calls,
    assess: candidate => {
      calls.push(candidate)
      const canonical = String(candidate?.canonical ?? '')
      if (!accepted) return { accepted: false, canonical, reason: reason || '还不合格' }
      registered.push(canonical)
      return { accepted: true, canonical, stage: 'confirm' }
    },
    status: () => ({ acceptedAssets: [...registered], stage: 'identify' }),
  }
}

const tool = chain => buildAssetChainTool({ assetChain: chain, projectRoot: () => '/p' })

await check('不传名字只列出已登记的，不偷偷登记', async () => {
  const chain = fakeChain({ registered: ['统一错误封装'] })
  const r = await tool(chain).execute({})
  assert.match(r.report, /统一错误封装/)
  assert.equal(chain.calls.length, 0, '只看不该调用 assess')
})

await check('一项都没登记时说清「还没有」，不写成 0 条', async () => {
  const r = await tool(fakeChain()).execute({})
  assert.match(r.report, /还没有登记过/)
})

await check('够格才登记，并给出归一后的名字', async () => {
  const chain = fakeChain()
  const r = await tool(chain).execute({ name: '统一的错误封装', workflows: 3, evidence: 'src/errors.js' })
  assert.match(r.report, /已登记/)
  assert.match(r.report, /统一的错误封装/)
  assert.equal(chain.calls.length, 1)
})

await check('不够格时原样转达「还差什么」，不当成错误也不帮忙凑数', async () => {
  const chain = fakeChain({ accepted: false, reason: '采用数 1 < 门槛 2，还差 1 个 workflow；evidence 缺失' })
  const r = await tool(chain).execute({ name: '某做法', workflows: 1 })
  assert.match(r.report, /还差 1 个 workflow/)
  assert.match(r.report, /evidence 缺失/)
})

await check('没给 workflows 时不替用户猜一个数（按 0 交给链自己判）', async () => {
  const chain = fakeChain()
  await tool(chain).execute({ name: '某做法' })
  assert.equal(chain.calls[0].workflows, 0, '不能替用户凑够门槛')
})

await check('别名和证据按逗号拆开，空项丢掉', async () => {
  const chain = fakeChain()
  await tool(chain).execute({ name: 'A', aliases: 'a1, , a2', evidence: 'f1.js, ,f2.js' })
  assert.deepEqual(chain.calls[0].aliases, ['a1', 'a2'])
  assert.deepEqual(chain.calls[0].evidence, ['f1.js', 'f2.js'])
})

await check('链不可用时如实说，不假装登记成功', async () => {
  const r = await buildAssetChainTool({ assetChain: null }).execute({ name: 'A' })
  assert.match(r.report, /不可用/)
})

await check('声明了 Host 要的 output（否则真机注册就失败）', async () => {
  const t = tool(fakeChain())
  assert.equal(t.output?.schema?.type, 'object')
  assert.ok(Array.isArray(t.output.schema.required) && t.output.schema.required.includes('report'))
  assert.equal(typeof t.output.render, 'function')
})

await check('execute 真的返回 { report } 字符串（不是空对象）', async () => {
  // 真机踩过：返回 {} 时 render 读到 undefined，模型收到空字符串——
  // 工具「注册成功、一调用什么都没有」，比注册失败更难发现。
  const r = await tool(fakeChain({ registered: ['X'] })).execute({})
  assert.equal(typeof r.report, 'string')
  assert.ok(r.report.length > 0)
})

console.log(`\n  ${passed} checks passed`)
