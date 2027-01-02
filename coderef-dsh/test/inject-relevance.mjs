/**
 * 注入相关性门回归：默认 injectMode='auto' 下，与项目/代码无关的纯讨论回合
 * 不再强制注入 CodeRef 上下文；相关回合照常注入；always/off 显式开关保持。
 *
 * 覆盖实测反馈：“已经回复issue了，麻烦你看看”这类讨论不应被 coderef-intent 整段塞满。
 */
import assert from 'node:assert/strict'

import { createPreStepHandler } from '../src/context/index.js'
import { checkUserAuthorization } from '../src/context/user-notice.js'
import { isProjectRelated } from '../src/context/relevance.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const HEADER = '[coderef-dsh · 项目意图]'
const fakeSet = {
  dir: 'intent', missing: false, proposals: 0, byId: new Map(), active: [],
  records: [
    { id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问，不改项目外文件' },
  ],
}

const userMsg = text => [{ role: 'user', source: { kind: 'user' }, content: text }]

function makeHandler({ injectMode, trace, withReaders = true } = {}) {
  const calls = { resident: 0, dream: 0, memory: 0, takeChanges: 0 }
  const handler = createPreStepHandler({
    intentSet: () => fakeSet,
    maxBytes: 4000,
    oncePerTurn: true,
    injectMode,
    trace: trace ?? {
      takeTurnChanges: () => { calls.takeChanges += 1; return undefined },
    },
    ...(withReaders ? {
      readResident: async () => { calls.resident += 1; return '[常驻] 深检通过（2s 前，回合结束后自动执行）' },
      readDream: async () => { calls.dream += 1; return '## 梦\n- [假设] 一条梦笔记' },
      readMemory: async () => { calls.memory += 1; return '[记忆] 环境事实\n- 工具：git' },
    } : {}),
  })
  return { handler, calls }
}

async function run(handler, session, turn, messages) {
  return handler(
    {
      agent: { session: { id: session } },
      turn,
      step: 1,
      signal: { aborted: false },
      ...(messages === undefined ? {} : { messages }),
    },
    async () => ({ kind: 'continue', messages: [] }),
  )
}

const injectedText = decision => {
  const appended = decision.messages ?? []
  if (appended.length === 0) return ''
  return appended.at(-1).content[0].text
}

console.log('\n# 1. 相关性分类')
check('代码/审计/修复/白名单等消息判为相关', () => {
  for (const text of [
    '帮我审计这个项目',
    '修复 src/app.js 的报错',
    '看下 package.json 的依赖',
    '把这条误报登记掉',
    '更新一下 README 文档',
    'run the tests please',
    'review this PR',
    '检查一下 .coderef 报告',
    'Find security vulnerabilities', // 6.7.1：英文安全词与 auditRouteLine 对齐
    'please check the injection risk',
    '帮我看看这个页面为什么白屏', // 6.7.1：中文开发口语不误判为闲聊
    '把按钮颜色改成蓝色',
    '这块逻辑有问题',
    '生成人话报告', // 6.7.3：显式的 CodeRef 报告请求仍判相关（「报告」收窄后补回）
    '打开人话报告',
  ]) {
    assert.equal(isProjectRelated(text), true, `应判为相关：${text}`)
  }
})
check('闲聊/讨论/回复 issue 不判为相关', () => {
  for (const text of [
    '今天天气不错，随便聊聊',
    '已经回复issue了，麻烦你看看',
    '你觉得这个方案怎么样？',
    '谢谢，辛苦了',
    '我们讨论一下晚饭吃什么',
    '说说你对这件事的看法',
    '今天写了个报告，好累', // 6.7.1：单独的「报告」不再误判为相关
  ]) {
    assert.equal(isProjectRelated(text), false, `不应判为相关：${text}`)
  }
})

console.log('\n# 2. 默认 auto：纯讨论不注入，相关回合照常注入')

const auto = makeHandler()
const skipDecision = await run(auto.handler, 's-chat', 1, userMsg('今天天气不错，随便聊聊'))
check('纯讨论回合：不注入、不读上下文（读函数一次都没调）', () => {
  assert.equal((skipDecision.messages ?? []).length, 0, '不应追加注入消息')
  assert.equal(auto.calls.resident, 0, 'readResident 不应被调用')
  assert.equal(auto.calls.dream, 0, 'readDream 不应被调用')
  assert.equal(auto.calls.memory, 0, 'readMemory 不应被调用')
})
check('纯讨论回合仍记录用户消息（白名单授权硬门不失效）', () => {
  const checkAuth = checkUserAuthorization('s-chat', '今天天气不错')
  assert.equal(checkAuth.ok, true, checkAuth.reason ?? '')
})

const replyIssueChat = await run(auto.handler, 's-issue-chat', 1, userMsg('已经回复issue了，麻烦你看看'))
check('截图同款消息（回复 issue 讨论）不注入 coderef-intent', () => {
  assert.equal((replyIssueChat.messages ?? []).length, 0)
})

const codeDecision = await run(auto.handler, 's-code', 1, userMsg('帮我审计这个项目，顺便看下 src/app.js'))
const codeText = injectedText(codeDecision)
check('代码/审计相关回合：正常注入上下文', () => {
  assert.ok(codeDecision.messages.length === 1, '应追加一条注入消息')
  assert.ok(codeText.includes('[引用规则] 注入不是证据'), '应包含引用规则')
  assert.ok(codeText.includes('[常驻] 深检通过'), '应包含 resident 行')
  assert.ok(codeText.includes(HEADER), '应包含意图摘要')
  assert.equal(auto.calls.resident >= 1, true, 'readResident 被调用')
})

console.log('\n# 3. 跳过不消费 turn changes，下一相关回合仍能拿到')
let takeChangesCalls = 0
const changesTrace = {
  takeTurnChanges: () => { takeChangesCalls += 1; return undefined },
  denialEntries: () => [],
}
const changeHandler = makeHandler({ trace: changesTrace })
const skipped = await run(changeHandler.handler, 's-changes', 1, userMsg('我们聊聊别的吧'))
check('跳过回合不调用 takeTurnChanges', () => {
  assert.equal((skipped.messages ?? []).length, 0)
  assert.equal(takeChangesCalls, 0, '跳过回合不应消费 turn changes')
})
const nextRelevant = await run(changeHandler.handler, 's-changes', 2, userMsg('继续修复那个文件'))
check('后续相关回合正常注入', () => {
  assert.equal((nextRelevant.messages ?? []).length, 1)
  assert.equal(takeChangesCalls, 1, '后续相关回合才消费 turn changes')
})

console.log('\n# 4. 显式开关')
const always = makeHandler({ injectMode: 'always' })
const alwaysDecision = await run(always.handler, 's-always', 1, userMsg('今天天气不错，随便聊聊'))
check('injectMode=always：闲聊回合仍注入（旧行为可保留）', () => {
  assert.equal((alwaysDecision.messages ?? []).length, 1)
  assert.ok(injectedText(alwaysDecision).includes('[引用规则]'))
})

const off = makeHandler({ injectMode: 'off' })
const offDecision = await run(off.handler, 's-off', 1, userMsg('帮我审计这个项目'))
check('injectMode=off：相关回合也不注入、不读上下文', () => {
  assert.equal((offDecision.messages ?? []).length, 0)
  assert.equal(off.calls.resident, 0)
})

const legacy = makeHandler({})
const legacyDecision = await run(legacy.handler, 's-legacy', 1, undefined)
check('缺少 messages 的宿主/旧调用：保持旧行为（照常注入）', () => {
  assert.equal((legacyDecision.messages ?? []).length, 1)
})

const nonUserOnly = makeHandler({})
const nonUserDecision = await run(nonUserOnly.handler, 's-injected', 1, [
  { role: 'user', source: { kind: 'coderef-intent' }, content: '帮我修复代码' },
])
check('只有注入消息、没有真人消息时按旧行为处理（不被注入文本误判）', () => {
  assert.equal((nonUserDecision.messages ?? []).length, 1)
})

console.log(`\n${passed} checks passed`)
