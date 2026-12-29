/** 每轮注入带 Windows 路径书写规范，防止模型再产出打不开的 </D:/...> 链接。 */
import assert from 'node:assert/strict'
import { createPreStepHandler, PATH_RULE } from '../src/context/index.js'

const set = {
  dir: 'intent', missing: false, proposals: 0, byId: new Map(), active: [],
  records: [{ id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问' }],
}
const handler = createPreStepHandler({
  intentSet: () => set,
  maxBytes: 4000,
  oncePerTurn: true,
})
const out = await handler(
  { agent: { session: { id: 's-path-rule' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
const text = out.messages?.[0]?.content?.[0]?.text ?? ''

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

check('路径规则常量明确禁止盘符前加 /', () => {
  assert.ok(PATH_RULE.includes('D:/...') && PATH_RULE.includes('</D:/...>'))
})

check('正常预算下每轮注入都带上路径规则', () => {
  assert.ok(text.includes('[路径规则]'), '注入里缺路径书写规范')
  assert.ok(text.includes(PATH_RULE))
})

check('路径规则不挤掉引用规则与 resident 硬文本', () => {
  assert.ok(text.includes('[引用规则] 注入不是证据'))
  assert.ok(text.includes('L0-0001'))
})

console.log(`\n${passed} checks passed`)
