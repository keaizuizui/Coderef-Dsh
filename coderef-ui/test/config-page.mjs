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

check('配置页带「LLM 模型」区（6.7.11 只读展示 + 指引），产物里也带上', () => {
  const src = readFileSync(join(PKG, 'src', 'client', 'config-page.js'), 'utf8')
  for (const needle of ['LLM 模型', 'llm.effective', 'LLM_SOURCE_LABELS', 'auxiliary', 'env-fallback', '未读取到模型信息']) {
    assert.ok(src.includes(needle), `config-page.js 缺少 ${needle}`)
  }
  // 6.7.11 起不再有本地模型偏好 / 下拉框：源码与产物都不应再出现这些旧标记。
  for (const needle of ['llmChoice', '__follow__', 'coderef-llm', 'parseLlmChoice', 'llmSelectOptions']) {
    assert.ok(!src.includes(needle), `config-page.js 不应再出现 ${needle}`)
  }
  // 产物是压缩 + ASCII 转义的中文，只断言 ASCII 标记（中文文案由 config-llm.mjs 在源码/DOM 上钉）。
  for (const needle of ['auxiliary', 'env-fallback', 'effective']) {
    assert.ok(bundle.includes(needle), `lib/client.js 缺少 ${needle}（改完 src 要 npm run bundle）`)
  }
  for (const needle of ['__follow__', 'llmChoice']) {
    assert.ok(!bundle.includes(needle), `lib/client.js 不应再含 ${needle}（改完 src 要 npm run bundle）`)
  }
})

console.log(`\n${passed} checks passed`)
