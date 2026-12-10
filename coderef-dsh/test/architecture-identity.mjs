/**
 * 3.4 架构身份注入：默认 reader 的生产路径验证。
 *
 * 为什么必须有这个文件：YAML 配置传不了函数，旧实现里 readArchitecture
 * 永远为 undefined，能力等于关着。这里只通过 apply() 的真实 pre-step 注入文本
 * 断言——直接读模块内部变量证明不了生产接线是通的。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const { apply } = await import('../src/index.js')

/** 内核 arch_audit.identity 的紧凑形状：verdicts/refs 必须原样被渲染。 */
const FILE_IDENTITY = [{
  class_name: 'FusionResearchBot',
  verdicts: ['活跃真身'],
  refs: [{ file: 'src/live/run.py', line: 12, sym: 'FusionResearchBot' }],
}]
const CALLBACK_IDENTITY = [{
  class_name: 'OnlyFromCallback',
  verdicts: ['孤本'],
  refs: [{ file: 'src/callback.py', line: 7, sym: 'OnlyFromCallback' }],
}]

/** 建一个隔离项目根；write 为 null 表示故意不放 identity.json。 */
function fixture(write) {
  const root = mkdtempSync(join(tmpdir(), 'arch-identity-'))
  if (write !== undefined) {
    const dir = join(root, '.coderef', 'arch')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'identity.json'), write)
  }
  return root
}

/** 跑真实 apply() → agent/pre-step，返回注入文本与警告日志。 */
async function injected(root, extraOptions = {}) {
  const warnings = []
  const disposers = []
  const preStepHandlers = []
  const ctx = {
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: {
      info: () => {}, debug: () => {}, error: () => {},
      warn: message => warnings.push(String(message)),
    },
    tools: { guard: () => {}, register: () => {} },
    on: (event, handler) => { if (event === 'agent/pre-step') preStepHandlers.push(handler) },
  }
  try {
    await apply(ctx, {
      projectRoot: root, intentDir: join(root, 'intent'),
      auditTool: false, dreamAutoRun: false, kernel: false,
      ...extraOptions,
    })
    assert.equal(preStepHandlers.length, 1, 'apply() 必须注册一个 pre-step')
    const decision = await preStepHandlers[0](
      { agent: { session: { id: `arch-identity-${root}` } }, turn: 1, step: 1 },
      async () => ({ kind: 'continue', messages: [] }),
    )
    return { text: JSON.stringify(decision?.messages ?? []), warnings }
  } finally {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* keep unwinding */ }
    }
  }
}

console.log('\n# B1 有 identity.json → 读到内核结构并注入 verdict + refs')
await check('默认 reader 读 .coderef/arch/identity.json，verdict 与证据原样进入注入', async () => {
  const { text } = await injected(fixture(JSON.stringify(FILE_IDENTITY)))
  assert.match(text, /\[架构身份\] 内核 arch_audit\.identity 结构化结论/)
  assert.match(text, /FusionResearchBot：活跃真身/)
  assert.match(text, /证据：src\/live\/run\.py:12 FusionResearchBot/)
  assert.doesNotMatch(text, /无架构身份数据|读取失败/)
})

await check('内核字段名的对象包装（{ identity: [...] }）也只取 identity 数组', async () => {
  const { text } = await injected(fixture(JSON.stringify({ identity: FILE_IDENTITY, other: '不要注入' })))
  assert.match(text, /FusionResearchBot：活跃真身/)
  assert.doesNotMatch(text, /不要注入|无架构身份数据/)
})

console.log('\n# B2 没有 identity.json → 如实说没有，不编造 verdict')
await check('文件不存在时 renderer 收到空数据，注入明写「无架构身份数据」', async () => {
  const { text, warnings } = await injected(fixture(undefined))
  assert.match(text, /\[架构身份\] 无架构身份数据/)
  assert.doesNotMatch(text, /活跃真身|孤本|内核 arch_audit\.identity|读取失败/)
  assert.deepEqual(warnings.filter(w => w.includes('架构身份')), [], '文件不存在是正常状态，不该就架构身份报警')
})

console.log('\n# B3 用户显式传函数 → 优先用用户的（向后兼容）')
await check('options.readArchitecture 覆盖默认文件读取', async () => {
  const { text } = await injected(fixture(JSON.stringify(FILE_IDENTITY)), {
    readArchitecture: async () => CALLBACK_IDENTITY,
  })
  assert.match(text, /OnlyFromCallback：孤本/)
  assert.match(text, /证据：src\/callback\.py:7 OnlyFromCallback/)
  assert.doesNotMatch(text, /FusionResearchBot|无架构身份数据/)
})

console.log('\n# B4 文件坏了 → 记日志、降级为「没有」、pre-step 不挂')
await check('坏 JSON 被捕获并告警，注入不编造 verdict 且其余段仍在', async () => {
  const { text, warnings } = await injected(fixture('{ "identity": [ 坏掉的 JSON'))
  assert.match(text, /\[架构身份\] 无架构身份数据/)
  assert.doesNotMatch(text, /活跃真身|孤本|内核 arch_audit\.identity/)
  assert.match(text, /coderef-dsh · 项目意图/, '架构读取失败不能拖垮其余注入段')
  assert.ok(warnings.some(w => w.includes('架构身份读取失败')), `应留下告警日志，实际：${JSON.stringify(warnings)}`)
})

console.log(`\n${passed} checks passed\n`)
