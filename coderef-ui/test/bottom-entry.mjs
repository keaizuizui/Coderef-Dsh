/** 底部状态栏「项目审计官」入口：打开/收起语义与构建产物。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOTTOM_ENTRY_ID, toggleAssistantPanel } from '../src/client/bottom-entry.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

check('底部入口 id 唯一确定', () => {
  assert.equal(BOTTOM_ENTRY_ID, 'coderef-assistant-bottom')
})

check('右侧栏收起时：展开并打开项目审计官', () => {
  const calls = []
  const ctx = {
    sidebarRight: {
      isExpanded: () => false,
      toggleExpanded: () => calls.push('expand'),
      openTab: (kind) => calls.push('open:' + kind),
    },
  }
  assert.equal(toggleAssistantPanel(ctx), true)
  assert.deepEqual(calls, ['expand', 'open:coderef-assistant'])
})

check('右侧栏已展开且已有本面板：收起该面板', () => {
  const calls = []
  const ctx = {
    sessionId: 's1',
    sidebarRight: {
      isExpanded: () => true,
      tabsIn: (id) => (id === 's1' ? [{ id: 'tab-1', kind: 'coderef-assistant' }] : []),
      closeIn: (id, tabId) => calls.push(`close:${id}:${tabId}`),
      openTab: () => calls.push('open'),
    },
  }
  assert.equal(toggleAssistantPanel(ctx), false)
  assert.deepEqual(calls, ['close:s1:tab-1'])
})

check('右侧栏已展开但没有本面板：打开它', () => {
  const calls = []
  const ctx = {
    sessionId: 's1',
    sidebarRight: {
      isExpanded: () => true,
      tabsIn: () => [{ id: 'tab-x', kind: 'files' }],
      openTab: (kind) => calls.push('open:' + kind),
    },
  }
  assert.equal(toggleAssistantPanel(ctx), true)
  assert.deepEqual(calls, ['open:coderef-assistant'])
})

check('没有 sidebarRight 服务时安全返回 false', () => {
  assert.equal(toggleAssistantPanel({}), false)
})

check('产物已注册到底部状态栏并带按钮样式', () => {
  assert.ok(bundle.includes('conversation.composer.dock'))
  assert.ok(bundle.includes('coderef-bottom-entry'))
})

console.log(`\n${passed} checks passed`)
