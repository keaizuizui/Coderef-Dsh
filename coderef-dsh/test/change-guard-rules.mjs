/**
 * 变更守卫：5.X 四类写前退化规则的回补。
 *
 * 只验守卫的决定，不碰内核：夹具都是临时目录里的真实文件，断言拒绝发生在
 * 写之前（返回值非空即拒绝），以及普通改动不会被误拦。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChangeGuard, countCategorySignals } from '../src/guards/change.js'
import { createTrace } from '../src/observation/trace.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-change-rules-'))
mkdirSync(join(root, 'src'), { recursive: true })

/** @param {string} rel @param {string} text */
function seed(rel, text) {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), text, 'utf8')
}

const guard = createChangeGuard({ projectRoot: () => root, mode: 'all', trace: createTrace() })

console.log('\n# 四类退化规则')

seed('src/validate.js', [
  'const clean = validate(input)',
  'const safe = sanitize(clean)',
  'export function run(input) {',
  '  return safe',
  '}',
].join('\n'))

check('CHANGE-03：校验链被删（validate/sanitize 全部消失）', () => {
  const reason = guard({
    name: 'write',
    arguments: {
      file_path: 'src/validate.js',
      content: [
        'const clean = input',
        'const safe = clean',
        'export function run(input) {',
        '  return safe',
        '}',
      ].join('\n'),
    },
  })
  assert.ok(reason, '应拒绝')
  assert.match(reason, /CHANGE-03/)
  assert.match(reason, /校验链/)
})

seed('src/retry.js', [
  'export function fetchIt(client) {',
  "  return client.get('/x', { retries: 3, timeout: 1000 })",
  '}',
].join('\n'))

check('CHANGE-04：重试/超时保护被削弱', () => {
  const reason = guard({
    name: 'write',
    arguments: {
      file_path: 'src/retry.js',
      content: [
        'export function fetchIt(client) {',
        "  return client.get('/x')",
        '}',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-04/)
  assert.match(reason, /重试/)
})

seed('src/constraints.js', [
  'export function check(name, items) {',
  '  assert(name.length > 0)',
  '  if (items.length > limit) return false',
  '  return true',
  '}',
].join('\n'))

check('CHANGE-05：输入约束被移除', () => {
  const reason = guard({
    name: 'write',
    arguments: {
      file_path: 'src/constraints.js',
      content: [
        'export function check(name, items) {',
        '  return true',
        '}',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-05/)
  assert.match(reason, /约束/)
})

seed('src/helper.js', [
  'export function helper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/consumer.js', [
  "import { helper } from './helper.js'",
  'export const value = helper(1)',
].join('\n'))

check('CHANGE-06：删除的导出仍被其他文件引用（回归风险）', () => {
  const reason = guard({
    name: 'edit',
    arguments: {
      file_path: 'src/helper.js',
      old_string: 'export function helper(x) {',
      new_string: 'export function helperV2(x) {',
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /helper/)
  assert.match(reason, /src\/consumer\.js/)
})

check('只改名字但无人引用时放行（普通重构不算回归）', () => {
  seed('src/lonely.js', [
    'export function lonely(x) {',
    "  if (!x) throw new Error('x')",
    '  return x',
    '}',
  ].join('\n'))
  const reason = guard({
    name: 'edit',
    arguments: {
      file_path: 'src/lonely.js',
      old_string: 'export function lonely(x) {',
      new_string: 'export function lonelyRenamed(x) {',
    },
  })
  assert.equal(reason, undefined)
})

console.log('\n# 不误伤与模式边界')

check('普通编辑（只加注释/新增分支）放行', () => {
  seed('src/ordinary.js', [
    'export function run(x) {',
    "  if (!x) throw new Error('x')",
    '  return x',
    '}',
  ].join('\n'))
  const reason = guard({
    name: 'edit',
    arguments: {
      file_path: 'src/ordinary.js',
      old_string: '  return x',
      new_string: '  // 保持原行为\n  return x',
    },
  })
  assert.equal(reason, undefined)
})

check('新文件没有基线，不做退化判断', () => {
  assert.equal(guard({
    name: 'write',
    arguments: { file_path: 'src/brand-new.js', content: 'export const a = 1\n' },
  }), undefined)
})

check('非代码文件（README）不套用代码能力规则', () => {
  seed('README.md', 'validate(input)\nsanitize(input)\n')
  assert.equal(guard({
    name: 'write',
    arguments: { file_path: 'README.md', content: '# 文档\n' },
  }), undefined)
})

check('test-deletion 模式只保留删测试规则，不跑四类退化', () => {
  const light = createChangeGuard({ projectRoot: () => root, mode: 'test-deletion' })
  seed('src/retry-light.js', 'timeout = 30\nretry = 3\n')
  assert.equal(light({
    name: 'write',
    arguments: { file_path: 'src/retry-light.js', content: 'x = 1\n' },
  }), undefined)
  const death = light({
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Delete File: src/a.test.js\n*** End Patch' },
  })
  assert.match(death, /CHANGE-01/)
})

console.log('\n# apply_patch 的行级退化')

seed('src/net.js', [
  'export function get(client) {',
  "  return client.get('/x', { retry: 2, timeout: 500 })",
  '}',
].join('\n'))

check('apply_patch 的 Update File 也走退化规则', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/net.js',
        '@@',
        "-  return client.get('/x', { retry: 2, timeout: 500 })",
        "+  return client.get('/x')",
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-04/)
})

check('countCategorySignals 分类计数可单测（守卫内部判据同源）', () => {
  assert.equal(countCategorySignals('retry(3); timeout=1', 'retry'), 2)
  assert.equal(countCategorySignals('retry(3)', 'constraint'), 0)
})

console.log(`\n${passed} checks passed`)
