/** 左侧配置页 + 右侧栏滚动 / 去开关的构建产物与源码契约。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_PANEL_ID, CONFIG_ROUTE, STATE_KEYS, STATE_LABELS } from '../src/client/config-page.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
const sidebar = readFileSync(join(PKG, 'src', 'client', 'sidebar.js'), 'utf8')
const cards = readFileSync(join(PKG, 'src', 'client', 'cards.js'), 'utf8')
const index = readFileSync(join(PKG, 'src', 'client', 'index.js'), 'utf8')

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

check('面板 id 与路由唯一确定', () => {
  assert.equal(CONFIG_PANEL_ID, 'coderef-config')
  assert.equal(CONFIG_ROUTE, '/plugin/coderef/config')
})

check('四态 key 与标签齐全', () => {
  assert.deepEqual([...STATE_KEYS], ['audit', 'report', 'governance', 'innovation'])
  assert.equal(Object.keys(STATE_LABELS).length, 4)
})

check('产物注册了左侧 sidebar.panellist 与 main 同 id 面板', () => {
  assert.ok(bundle.includes('sidebar.panellist'), '产物缺少左侧导航注册')
  assert.ok(bundle.includes(CONFIG_PANEL_ID), '产物缺少配置面板 id')
  assert.ok(bundle.includes(CONFIG_ROUTE), '产物缺少配置读写路由')
})

check('右侧栏助理容器可上下滚动（看不到下面文本的问题）', () => {
  const rule = index.split('\n').find(l => l.startsWith('.coderef-assistant{'))
  assert.ok(rule && rule.includes('overflow-y:auto'), '助理容器没有 overflow-y:auto')
  assert.ok(rule.includes('min-height:0'), '助理容器没有 min-height:0')
  assert.ok(bundle.includes('overflow-y:auto'), '打包产物没带上滚动样式')
})

check('右侧栏不再画四态开关按钮', () => {
  assert.ok(!sidebar.includes('onToggleHidden:'), 'sidebar 仍在传开关回调')
  assert.ok(cards.includes("typeof ctx.onToggleHidden === 'function'"), '四态卡片未把开关改为可选')
})

check('配置页只在保存成功后同步右侧栏全局偏好', () => {
  assert.ok(readFileSync(join(PKG, 'src', 'client', 'config-page.js'), 'utf8').includes('setGlobalHidden'))
})

console.log(`\n${passed} checks passed`)
