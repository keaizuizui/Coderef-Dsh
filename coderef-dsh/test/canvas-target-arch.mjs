/**
 * R1：目标架构读取层。
 *
 * 重点不是"能读文件"，而是三种 mode 不混：
 *   declared  —— 有合法的人写口径；
 *   heuristic —— 没有这份文件（不是"架构为空"）；
 *   invalid   —— 有文件但不合法：必须逐条报错并拒绝出图。
 *
 * 另外校验字段口径与内核 `target_arch_schema` 同名（tech_roles/target_modules/
 * business_flows/steps/branches/sub_module_refs），避免两套 JSON 语言。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  declaredHandoffs, describeTargetArch, readTargetArch, validateTargetArch,
} from '../src/canvas/target-arch.js'
import { fixtureTargetArch, withBranch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-ta-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const archPath = join(root, '.coderef', 'target_arch.json')
mkdirSync(join(root, '.coderef'), { recursive: true })

console.log('\n# R1 target-arch：三态读取 / 字段口径 / 人写交接')

check('1. 没有 target_arch.json → heuristic，并说清"还没有业务定义"', () => {
  const read = readTargetArch({ projectRoot: root })
  assert.equal(read.mode, 'heuristic')
  assert.match(read.reason, /还没有业务定义/)
  assert.deepEqual(read.errors, [])
  assert.equal(read.arch, null)
})

check('2. 合法 target_arch → declared；角色/流程/步骤计数正确', () => {
  writeFileSync(archPath, `${JSON.stringify(withBranch(fixtureTargetArch()), null, 2)}\n`, 'utf8')
  const read = readTargetArch({ projectRoot: root })
  assert.equal(read.mode, 'declared')
  assert.equal(read.errors.length, 0)
  const summary = describeTargetArch(read.arch)
  assert.deepEqual(summary, { roles: 3, flows: 1, steps: 3, constraints: 1 })
})

check('3. 分支字段按内核同名口径校验收下（type/condition/to）', () => {
  const arch = withBranch(fixtureTargetArch())
  assert.equal(validateTargetArch(arch).ok, true)
})

check('4. 坏 JSON → invalid（不静默降级成 heuristic）', () => {
  writeFileSync(archPath, '{ 这不是 JSON', 'utf8')
  const read = readTargetArch({ projectRoot: root })
  assert.equal(read.mode, 'invalid')
  assert.match(read.errors[0], /读不了|不是合法 JSON/)
})

check('5. 缺必填键 / 引用不存在的角色 / 分支指向不存在的步骤：都要报出来', () => {
  const broken = {
    tech_roles: [{ id: 'memory', name: '记忆', target_modules: ['a'] }],
    business_flows: [{
      id: 'f',
      name: '流',
      steps: [
        { id: 's1', name: '一步', tech_roles: ['ghost'] },
        { id: 's2', name: '二步', branches: [{ to: 'nowhere', type: 'jump', condition: 1 }] },
      ],
    }],
    constraints: [{ from: 'memory', to: 'ghost', rule: 'no_dependency' }],
  }
  const verdict = validateTargetArch(broken)
  assert.equal(verdict.ok, false)
  const text = verdict.errors.join('\n')
  assert.match(text, /缺少顶层必填键: version/)
  assert.match(text, /引用了未定义的角色: ghost/)
  assert.match(text, /branches\[0\]\.type 必须为 'loop'\|'if'\|'fallback'/)
  assert.match(text, /branches\[0\]\.to 引用了本 flow 中不存在的步骤 id: nowhere/)
  assert.match(text, /constraints\[0\]\.to 引用了未定义的角色: ghost/)
})

check('6. 人写的交接语义只从 handoffs[] 取；没写就不许自动命名', () => {
  const map = declaredHandoffs(fixtureTargetArch())
  assert.equal(map.get('memory|judge'), '交证据')
  assert.equal(map.get('judge|deliver'), '交结论')
  assert.equal(map.get('deliver|judge'), '请拍板')
  assert.equal(declaredHandoffs({ version: '1', tech_roles: [] }).size, 0)
  assert.equal(declaredHandoffs(null).size, 0)
})

check('7. 空 tech_roles 数组仍合法（人可以先只写角色骨架，再补模块）', () => {
  const verdict = validateTargetArch({ version: '1', tech_roles: [] })
  assert.equal(verdict.ok, true)
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
