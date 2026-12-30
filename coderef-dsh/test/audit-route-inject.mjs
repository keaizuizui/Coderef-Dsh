/**
 * 让自然审计请求真的走 `coderef_*` 的三条文本判据（纯函数 + 注入文本，不碰内核）。
 *
 * 背景是真实回合里的失败：模型读到注入里那句「主要在硬编码密码、命令注入」，
 * 就把它当证据复述，一次工具都没调。所以这里断言的不是文案好看，而是：
 *   1. 注入永远带着「注入不是证据」和「要证据去 coderef_audit」两行，预算再紧也不裁；
 *   2. 审计类请求会多一行指路，非审计请求没有，插件自己的注入不会自我续命；
 *   3. 注入粒度收缩到位：L2 摘要不打 statement，审计结论不给标题与文件名。
 */
import assert from 'node:assert/strict'

import { auditRouteLine, createPreStepHandler } from '../src/context/index.js'
import { auditConclusion } from '../src/context/audit-conclusion.js'
import { renderDigest } from '../src/intent/compile.js'

let passed = 0
/** @param {string} label @param {() => Promise<void>} fn */
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const SET = {
  dir: 'intent',
  missing: false,
  proposals: 0,
  byId: new Map(),
  active: [],
  records: [
    { id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问，不改项目外文件' },
  ],
}

/** 一条普通用户消息。 @param {string} text */
const said = (text) => [{ role: 'user', content: [{ type: 'text', text }] }]

/**
 * 跑一次 pre-step，返回注入文本。
 * @param {unknown[]} messages
 * @param {number} [maxBytes]
 */
async function inject(messages, maxBytes = 2000) {
  const handler = createPreStepHandler({
    intentSet: () => SET,
    maxBytes,
    oncePerTurn: true,
    // 这里验证的是注入格式/预算/指路行本身，不是相关性门；固定 always。
    injectMode: 'always',
  })
  const decision = await handler(
    { agent: { session: { id: 'route-test' } }, turn: 1, step: 1, signal: { aborted: false }, messages },
    async () => ({ kind: 'continue', messages: [] }),
  )
  return decision.messages.at(-1).content[0].text
}

await check('注入永远带两行硬文本，预算压到极限也不裁', async () => {
  const text = await inject(said('随便聊聊'))
  assert.ok(text.includes('[引用规则] 注入不是证据'), '缺引用规则')
  assert.ok(text.includes('[下一步] 要证据 → coderef_audit'), '缺下一步指路')

  // 60 字符预算下 intent 会被挤到只剩 L0，这两行仍须在场（atomic 不参与裁剪）。
  const tiny = await inject(said('随便聊聊'), 60)
  assert.ok(tiny.includes('[引用规则] 注入不是证据'), '小预算下引用规则被裁掉了')
  assert.ok(tiny.includes('[下一步] 要证据 → coderef_audit'), '小预算下下一步指路被裁掉了')
})

await check('审计类请求追加指路，非审计请求不加，插件自己的注入不触发', async () => {
  for (const ask of ['帮我审计一下这个项目', '这里有没有 SQL注入 风险', '这些代码安全吗', 'any security issue?']) {
    const line = auditRouteLine(said(ask))
    assert.match(line, /^\[路由\]/, `未命中：${ask}`)
    assert.ok(line.includes('建议先 `coderef_audit`'), `缺指路：${ask}`)
  }
  assert.equal(auditRouteLine(said('把按钮颜色改成蓝色')), '')
  assert.equal(auditRouteLine(undefined), '')
  assert.equal(auditRouteLine([]), '')

  // 注入消息也是 user 角色，里面自带「coderef_audit」：不能拿它当用户请求。
  const selfInjected = [{
    role: 'user',
    content: [{ type: 'text', text: '[下一步] 要证据 → coderef_audit' }],
    source: { kind: 'coderef-intent' },
  }]
  assert.equal(auditRouteLine(selfInjected), '', '插件自己的注入不该触发行内指路')
  assert.equal(
    auditRouteLine(said('把按钮颜色改成蓝色').concat([{
      role: 'user',
      content: [{ type: 'text', text: '本轮有 3 条安全风险，技能目录：coderef_audit' }],
      source: { kind: 'runtime-context' },
    }])),
    '',
    '宿主注入的上下文不当作人说的话',
  )
  // 真人消息带 source.kind='user' 时仍要命中。
  assert.match(
    auditRouteLine([{ role: 'user', content: [{ type: 'text', text: '帮我看看有没有漏洞' }], source: { kind: 'user' } }]),
    /建议先 `coderef_audit`/,
  )

  const routed = await inject(said('帮我审计 SQL注入'))
  assert.match(routed, /建议先 `coderef_audit`/, '命中关键词时注入里没出现指路行')
})

await check('注入粒度已收缩：L2 摘要不打 statement，审计结论不带标题与文件名', async () => {
  const digest = renderDigest({
    dir: 'intent',
    missing: false,
    proposals: 0,
    byId: new Map(),
    active: [],
    records: [
      {
        id: 'L2-0001',
        tier: 'L2',
        status: 'open',
        title: '要不要把权限模型收拢',
        statement: '当前权限判断散落在 7 个文件里',
        skill_hint: 'coderef-probe',
      },
      { id: 'L0-0002', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问' },
    ],
  })
  assert.ok(digest.includes('L2-0001'), 'L2 记录本身仍要出现')
  assert.ok(digest.includes('要不要把权限模型收拢'), 'L2 标题要保留')
  assert.doesNotMatch(digest, /当前权限判断散落/, 'L2 statement 不该进摘要')
  assert.ok(digest.includes('未定型，不得当作约束执行'))
  assert.ok(digest.includes('skill: coderef-probe'))
  assert.match(digest, /最小权限 — 只读访问/, 'L0/L1 的 statement 仍要保留')

  const line = auditConclusion({
    available: true,
    high: 2,
    medium: 0,
    low: 0,
    top: [
      { title: '硬编码密码', file: 'src/config.js', severity: 'high' },
      { title: '命令注入', file: 'src/shell.js', severity: 'high' },
    ],
  })
  assert.match(line, /2 件高危等你拿主意/, '结论要给类别与件数')
  assert.doesNotMatch(line, /硬编码密码|命令注入|config\.js|shell\.js/, '结论不该带标题或文件名')
})

console.log(`\n  ${passed} checks passed`)
