/**
 * Agent 工具设计契约门：docs/agent-tool-contract.md 已是定稿，不是空口声明。
 * 核对其自检清单、代码落点与「口径必须和工作实现一致」这几条可机读的硬约束，
 * 供 docs-claims.json 作为行为证据引用。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeTriggers } from '../src/resident/triggers.js'
import { OUTCOMES } from '../src/resident/outbox.js'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const root = dirname(here)
const docPath = join(root, 'docs', 'agent-tool-contract.md')
const doc = readFileSync(docPath, 'utf8')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

check('契约已定稿（标题不再标草案）', () => {
  assert.match(doc.split(/\r?\n/)[0], /^# Agent 工具设计契约\s*$/)
  assert.ok(!doc.includes('（草案）'))
})

check('第 8 节自检清单 14 条完整保留', () => {
  const items = doc.split(/\r?\n/).filter(l => /^- \[ \] /.test(l))
  assert.equal(items.length, 14, `清单应有 14 条，实际 ${items.length}`)
})

check('文档引用的代码落点都真实存在', () => {
  for (const rel of [
    'coderef-dsh/src/resident/triggers.js',
    'coderef-dsh/src/resident/outbox.js',
    'coderef-dsh/test/governance-probe.mjs',
  ]) {
    assert.ok(existsSync(join(root, rel)), `落点缺失：${rel}`)
  }
})

check('触发面分档口径与实现一致（7 个：4 已实现 / 1 部分 / 2 做不到）', () => {
  assert.equal(summarizeTriggers(), '7 个触发面：已实现 4、部分 1、做不到 2')
  assert.ok(doc.includes('4 已实现 / 1 部分 / 2 做不到'))
})

check('发件箱三出口口径与实现一致（无第四种结局）', () => {
  assert.deepEqual([...OUTCOMES], ['notify', 'silent', 'defer'])
  assert.ok(doc.includes('`notify` / `silent` / `defer`'))
})

console.log('\n  ok  agent tool contract: 14 checklist items, 7 triggers 4/1/2, 3 outbox outcomes')
console.log(`\n${passed} checks passed`)
