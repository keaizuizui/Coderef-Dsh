/**
 * 变更守卫：5.X 四类写前退化规则的回补。
 *
 * 只验守卫的决定，不碰内核：夹具都是临时目录里的真实文件，断言拒绝发生在
 * 写之前（返回值非空即拒绝），以及普通改动不会被误拦。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CHANGE_RULE_IDS, createChangeGuard, countCategorySignals } from '../src/guards/change.js'
import { touchedPaths } from '../src/guards/patch.js'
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

check('CHANGE_RULE_IDS 与源码里实际 deny 的 CHANGE-0n 一致（真源常量不漂移）', () => {
  // 规则本体（src/rules/ontology.js / scripts/rules-ontology.mjs）引用的 CHANGE id 以此常量为真源；
  // 这里直接扫 change.js 源码里 deny(..., 'CHANGE-0n', ...) 的实际用法，新增/改名没同步常量就红。
  const source = readFileSync(new URL('../src/guards/change.js', import.meta.url), 'utf8')
  const used = [...new Set([...source.matchAll(/\bdeny\([^)\n]*?'(CHANGE-\d+)'/g)].map(m => m[1]))].sort()
  assert.ok(used.length > 0, '源码里应至少扫到一条 CHANGE 规则号')
  assert.deepEqual([...CHANGE_RULE_IDS].sort(), used, 'CHANGE_RULE_IDS 必须等于 change.js 里实际拒绝的规则号')
})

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

console.log('\n# shell 删除/移动测试文件（CHANGE-01）')

// 6.0.1 的真实回合里，模型用 `bash rm test_app.py` 删掉了测试文件，而 CHANGE-01
// 当时只挂在 apply_patch 上。下面这组就是那次绕过的最小复现与它的边界。
const bash = command => guard({ name: 'bash', arguments: { command } })

check('rm 删除测试文件按 CHANGE-01 拒绝', () => {
  for (const command of [
    'rm test_app.py',
    'rm -f src/app.test.js',
    'rm -rf __tests__',
    'rm -f "a b.test.js"',
    'ls && rm -f test_app.py',
  ]) {
    const reason = bash(command)
    assert.match(String(reason), /CHANGE-01/, `${command} 应被拒绝`)
  }
})

check('del / unlink / Remove-Item / git rm 同样按 CHANGE-01 拒绝', () => {
  for (const command of [
    'del spec.js',
    'unlink helper.test.mjs',
    'Remove-Item x.spec.ts',
    'git rm tests/foo_test.py',
    'sudo rm -f ./pkg/x_test.go',
  ]) {
    assert.match(String(bash(command)), /CHANGE-01/, `${command} 应被拒绝`)
  }
})

check('解释器 -c 里的删除也要看得见', () => {
  for (const command of ['bash -c "rm test_a.py"', 'sh -lc "cd x && rm -f a.spec.ts"']) {
    assert.match(String(bash(command)), /CHANGE-01/, `${command} 应被拒绝`)
  }
})

check('mv 把测试移出测试路径按 CHANGE-01 拒绝', () => {
  const reason = bash('mv app.test.js src/app.js')
  assert.match(String(reason), /CHANGE-01/)
  assert.match(String(reason), /app\.test\.js → src\/app\.js/)
})

check('普通删除与移动不被误伤', () => {
  for (const command of [
    'rm -rf build',
    'rm -rf node_modules',
    'rm build/output.txt',
    'rm test-results.log',
    'rm -f $FILE',
    'rm -f *.py',
    'git rm --cached a.test.js',
    'mv app.py app2.py',
    'mv test_x.py tests/',
    'echo hi > out.txt',
    'ls -la',
  ]) {
    assert.equal(bash(command), undefined, `${command} 不应被拒绝`)
  }
})

check('test-deletion 模式也拦 shell 删除', () => {
  const light = createChangeGuard({ projectRoot: () => root, mode: 'test-deletion' })
  assert.match(String(light({ name: 'bash', arguments: { command: 'rm test_app.py' } })), /CHANGE-01/)
  assert.equal(light({ name: 'bash', arguments: { command: 'rm build/out.txt' } }), undefined)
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

console.log('\n# CHANGE-06 不误伤：注释与原子重命名')

seed('src/annotated.js', [
  'export function annotated(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/annotated-caller.js', [
  "import { annotated } from './annotated.js'",
  '// 说明：annotated 只在这里调用，下面这行是注释，不是调用',
  'export const value = 1',
].join('\n'))

check('只在注释里出现的符号不算外部引用', () => {
  // 调用方文件里 annotated 只出现在注释中（import 那行被替换后）：
  // 旧实现按原文扫，会把注释当成引用，删导出就被误判成回归。
  seed('src/annotated-caller.js', [
    '// 说明：annotated 已废弃，这里只是备注',
    'export const value = 1',
  ].join('\n'))
  const reason = guard({
    name: 'edit',
    arguments: {
      file_path: 'src/annotated.js',
      old_string: 'export function annotated(x) {',
      new_string: 'export function annotatedV2(x) {',
    },
  })
  assert.equal(reason, undefined)
})

check('注释掉的导出声明不被当成真导出', () => {
  seed('src/legacy-comment.js', [
    '// export function legacy() {}',
    'export const live = 1',
  ].join('\n'))
  seed('src/legacy-user.js', "export const legacy = 'mentioned'\n")
  const reason = guard({
    name: 'edit',
    arguments: {
      file_path: 'src/legacy-comment.js',
      old_string: '// export function legacy() {}',
      new_string: '// 旧的 legacy 入口已删除',
    },
  })
  assert.equal(reason, undefined)
})

seed('src/ren.js', [
  'export function oldName(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/ren-user.js', [
  "import { oldName } from './ren.js'",
  'export const value = oldName(1)',
].join('\n'))

check('原子重命名：定义与调用方在同一次 apply_patch 里一起改，不判回归', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/ren.js',
        '@@',
        '-export function oldName(x) {',
        '+export function newName(x) {',
        '*** Update File: src/ren-user.js',
        '@@',
        "-import { oldName } from './ren.js'",
        "+import { newName } from './ren.js'",
        '-export const value = oldName(1)',
        '+export const value = newName(1)',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.equal(reason, undefined)
})

seed('src/keep-alive.js', [
  'export function keepAlive(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/keep-alive-user.js', [
  "import { keepAlive } from './keep-alive.js'",
  'export const value = keepAlive(1)',
].join('\n'))

check('同一补丁只给调用方加无关注释，仍按 CHANGE-06 拦截', () => {
  // 负向：调用方被 touch 但引用没改。按 touched 列表整体豁免会让这种
  // 「删导出 + 顺手加一行注释」直接放行，等于规则失效。
  seed('src/keep-alive-user.js', [
    "import { keepAlive } from './keep-alive.js'",
    'export const value = keepAlive(1)',
  ].join('\n'))
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/keep-alive.js',
        '@@',
        '-export function keepAlive(x) {',
        '+export function keepAliveV2(x) {',
        '*** Update File: src/keep-alive-user.js',
        '@@',
        '+// 顺手加一行无关注释',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason, '调用方仍引用被删符号，必须拒绝')
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /keep-alive-user\.js/)
})

seed('src/rename-case/uniqueHelper.js', [
  'export function uniqueHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/rename-case/uniqueHelperUser.js', [
  "import { uniqueHelper } from './uniqueHelper.js'",
  "console.log('uniqueHelper was renamed')",
  'export const value = uniqueHelper(1)',
].join('\n'))

check('协调重命名：同名模块路径与日志字符串不算符号引用', () => {
  // 反向误伤：'./uniqueHelper.js' 与 'uniqueHelper was renamed' 只是文本，
  // 调用方已经改用 uniqueHelperV2，不能因为字符串里出现旧名就拒绝。
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/rename-case/uniqueHelper.js',
        '@@',
        '-export function uniqueHelper(x) {',
        '+export function uniqueHelperV2(x) {',
        '*** Update File: src/rename-case/uniqueHelperUser.js',
        '@@',
        "-import { uniqueHelper } from './uniqueHelper.js'",
        "+import { uniqueHelperV2 } from './uniqueHelper.js'",
        '-export const value = uniqueHelper(1)',
        '+export const value = uniqueHelperV2(1)',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.equal(reason, undefined)
})

check('剥字符串不放宽：字符串外的真实引用仍按 CHANGE-06 拦截', () => {
  seed('src/rename-case/uniqueHelperUser.js', [
    "import { uniqueHelperV2 } from './uniqueHelper.js'",
    "console.log('uniqueHelper was renamed')",
    'export const value = uniqueHelper(1)',
  ].join('\n'))
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/rename-case/uniqueHelper.js',
        '@@',
        '-export function uniqueHelper(x) {',
        '+export function uniqueHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /uniqueHelperUser\.js/)
})

seed('src/rename-case/addTarget.js', [
  'export function addTarget(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))

check('同批 Add File 引用被删导出：CHANGE-06 拦截', () => {
  // 新文件还没落盘，目录扫描看不到；不把 Add File 正文纳入检查就能绕过。
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/rename-case/addTarget.js',
        '@@',
        '-export function addTarget(x) {',
        '+export function addTargetV2(x) {',
        '*** Add File: src/rename-case/addedCaller.js',
        "+import { addTarget } from './addTarget.js'",
        '+export const v = addTarget(1)',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /addedCaller\.js/)
})

seed('src/rename-case/stringOnlyTarget.js', [
  'export function stringOnlyTarget(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))

check('Add File 里只出现同名字符串不算引用（放行）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/rename-case/stringOnlyTarget.js',
        '@@',
        '-export function stringOnlyTarget(x) {',
        '+export function stringOnlyTargetV2(x) {',
        '*** Add File: src/rename-case/notes.js',
        "+console.log('stringOnlyTarget was renamed')",
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.equal(reason, undefined)
})

console.log('\n# apply_patch 的 Move to 不再绕过路径规则')

check('Move 的源与目的都算被触碰路径（写权/意图规则看得到两端）', () => {
  assert.deepEqual(
    touchedPaths('apply_patch', {
      input: '*** Begin Patch\n*** Update File: src/a.js\n*** Move to: src/b.js\n*** End Patch',
    }),
    ['src/a.js', 'src/b.js'],
  )
})

seed('src/legacy.test.js', 'export const t = 1\n')

check('把测试文件移到非测试路径等同删除测试（CHANGE-01）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: '*** Begin Patch\n*** Update File: src/legacy.test.js\n*** Move to: src/legacy.js\n*** End Patch',
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-01/)
  assert.match(reason, /移出测试路径/)
})

seed('src/guarded.js', [
  'export function guarded(x) {',
  '  assert(x !== null)',
  '  assert(x.length > 0)',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/plain.js', 'export const plain = 1\n')

check('Move 覆盖目的文件时，目的文件原有的校验能力也要受检', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: '*** Begin Patch\n*** Update File: src/plain.js\n*** Move to: src/guarded.js\n*** End Patch',
    },
  })
  assert.ok(reason, '把无校验的文件搬到有校验的文件上，应拒绝')
  assert.match(reason, /CHANGE-0[23]/)
})

seed('src/hop.js', [
  'export function hop(x) {',
  '  assert(x !== null)',
  '  assert(x.length > 0)',
  '  return x',
  '}',
].join('\n'))

check('Move 块里顺手删守卫：源文件同样进入退化检查', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/hop.js',
        '*** Move to: src/hop-v2.js',
        '@@',
        '-  assert(x !== null)',
        '-  assert(x.length > 0)',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason, 'Move 同时删除校验，不能因为换了路径就跳过检查')
  // 2 → 0 会先命中 CHANGE-02；无论哪条先命中，关键是「删守卫被看见了」。
  assert.match(reason, /CHANGE-0[235]/)
  // 拒绝信息要说「源 → 目的」，不能只报已经搬走的源路径。
  assert.match(reason, /src\/hop\.js → src\/hop-v2\.js/)
})

seed('src/victim.test.js', 'export const victim = 1\n')
seed('src/payload.js', 'export const payload = 1\n')

check('Move 覆盖已有测试文件也按 CHANGE-01 拒绝', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: '*** Begin Patch\n*** Update File: src/payload.js\n*** Move to: src/victim.test.js\n*** End Patch',
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-01/)
  assert.match(reason, /覆盖了已有测试文件/)
})

seed('src/pure-guarded.js', [
  'export function pureGuarded(x) {',
  '  assert(x !== null)',
  '  return x',
  '}',
].join('\n'))

check('纯搬家（内容不变、目的不存在）放行，不误伤', () => {
  assert.equal(guard({
    name: 'apply_patch',
    arguments: {
      input: '*** Begin Patch\n*** Update File: src/pure-guarded.js\n*** Move to: src/pure-guarded-v2.js\n*** End Patch',
    },
  }), undefined)
})

seed('src/lex-target.js', [
  'export function lexHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/lex-tpl.js', 'export const v = `${lexHelper(1)}`\n')

check('模板插值 ${…} 里的调用仍算引用，CHANGE-06 拦截', () => {
  // 旧的正则整段清空模板字面量，会把插值里的真实调用一起吞掉。
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/lex-target.js',
        '@@',
        '-export function lexHelper(x) {',
        '+export function lexHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /lex-tpl\.js/)
})

seed('src/fstr_target.py', [
  'def fstr_helper(x):',
  '    if not x:',
  "        raise ValueError('x')",
  '    return x',
].join('\n'))
seed('src/fstr_user.py', 'def use():\n    return f"{fstr_helper(1)}"\n')

check('Python f-string 表达式里的调用仍算引用，CHANGE-06 拦截', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/fstr_target.py',
        '@@',
        '-def fstr_helper(x):',
        '+def fstr_helper_v2(x):',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /fstr_user\.py/)
})

seed('src/apos_target.js', [
  'export function aposHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/apos_user.js', 'const label = "it\'s"; export const v = aposHelper(1); export const other = \'x\'\n')

check('"it\'s" 同行引号错配不再吞掉真实调用', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/apos_target.js',
        '@@',
        '-export function aposHelper(x) {',
        '+export function aposHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /apos_user\.js/)
})

seed('src/cmt_target.js', [
  'export function cmtHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/cmt_user.js', "/* don't */ export const v = cmtHelper(1); export const other = 'x'\n")

check('块注释里的撇号不再吞掉注释后的真实调用', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/cmt_target.js',
        '@@',
        '-export function cmtHelper(x) {',
        '+export function cmtHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /cmt_user\.js/)
})

seed('src/floor_target.py', [
  'def floor_helper(x):',
  '    if not x:',
  "        raise ValueError('x')",
  '    return x',
].join('\n'))
seed('src/floor_user.py', 'def use(n):\n    return n // 2 + floor_helper(n)\n')

check('Python // 是整除，不能当注释截断掉后面的调用', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/floor_target.py',
        '@@',
        '-def floor_helper(x):',
        '+def floor_helper_v2(x):',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /floor_user\.py/)
})

seed('src/mod-target.mts', [
  'export function mtsHelper(x: number) {',
  "  if (x < 0) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/mod-user.cts', "import { mtsHelper } from './mod-target.mts'\nexport const v = mtsHelper(1)\n")

check('.mts / .cts 纳入 CHANGE-06 的语言识别', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/mod-target.mts',
        '@@',
        '-export function mtsHelper(x: number) {',
        '+export function mtsHelperV2(x: number) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /mod-user\.cts/)
})

seed('src/retry-comment.js', [
  '// retry with timeout: 3 attempts',
  'export function load(x) {',
  "  const label = 'retry on timeout'",
  '  return x',
  '}',
].join('\n'))

check('注释/字符串里的 retry、timeout 不算能力退化（CHANGE-04 不误伤）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/retry-comment.js',
        '@@',
        '-// retry with timeout: 3 attempts',
        ' export function load(x) {',
        "-  const label = 'retry on timeout'",
        '   return x',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.equal(reason, undefined)
})

seed('src/retry-real.js', [
  'const options = { retry: 3, timeout: 1000 }',
  'export function load(x) {',
  '  return x',
  '}',
].join('\n'))

check('真实的重试/超时配置被删，仍按 CHANGE-04 拦截', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/retry-real.js',
        '@@',
        '-const options = { retry: 3, timeout: 1000 }',
        ' export function load(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-04/)
})

seed('src/re_target.js', [
  'export function reHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/re_user.js', "export function use(x) { if (/it's/.test(x)) return reHelper(1); return null }\n")

check('return 后的正则字面量不再被当成除号（/it\'s/ 后的调用仍算引用）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/re_target.js',
        '@@',
        '-export function reHelper(x) {',
        '+export function reHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /re_user\.js/)
})

seed('src/div_target.js', [
  'export function divHelper(x) {',
  "  if (!x) throw new Error('x')",
  '  return x',
  '}',
].join('\n'))
seed('src/div_user.js', 'export function use(n) { n++ / divHelper(1) / n; return n }\n')

check('后缀 ++ 之后的 / 是除法，不再被当成正则开头', () => {
  // 旧判定看到前一个字符是 + 就按正则吞到下一个 /，把中间的 helper 调用吃掉。
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/div_target.js',
        '@@',
        '-export function divHelper(x) {',
        '+export function divHelperV2(x) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /div_user\.js/)
})

seed('src/view-target.tsx', 'export function tsxHelper(x: number) {\n  return x\n}\n')
seed('src/view-user.tsx', "export const View = () => <p>it's {tsxHelper(1)}</p>\n")

check('.tsx JSX 文本里的撇号不再吞掉同一行表达式引用', () => {
  // JSX 文本不是 JS 字符串；识别文本边界后，{tsxHelper(1)} 仍按代码保留。
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/view-target.tsx',
        '@@',
        '-export function tsxHelper(x: number) {',
        '+export function tsxHelperV2(x: number) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /view-user\.tsx/)
})

seed('src/generic-tsx.tsx', [
  'export function genericHelper(x: number) {',
  '  return x',
  '}',
].join('\n'))
seed('src/generic-user.tsx', [
  'export const useIt = <T,>(x: T) => genericHelper(1)',
  'export const useIt2 = <T extends object>(x: T) => genericHelper(2)',
].join('\n'))

check('.tsx 的泛型箭头不被当成 JSX（引用仍能被 CHANGE-06 看见）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/generic-tsx.tsx',
        '@@',
        '-export function genericHelper(x: number) {',
        '+export function genericHelperV2(x: number) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /generic-user\.tsx/)
})

seed('src/compare-tsx.tsx', [
  'export function compareHelper(x: number) {',
  '  return x',
  '}',
].join('\n'))
seed('src/compare-user.tsx', [
  'export function pick(a: number, b: number) {',
  '  if (a < b) return compareHelper(1)',
  '  return 0',
  '}',
].join('\n'))

check('.tsx 里的小于号比较不被当成 JSX（后续引用不丢）', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/compare-tsx.tsx',
        '@@',
        '-export function compareHelper(x: number) {',
        '+export function compareHelperV2(x: number) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /compare-user\.tsx/)
})

seed('src/nested-tsx.tsx', [
  'export function nestedHelper(x: number) {',
  '  return x',
  '}',
].join('\n'))
seed('src/nested-user.tsx', [
  'export const View = () => (',
  "  <div className=\"box\" onClick={() => nestedHelper(1)}>",
  "    <span>don't panic</span>",
  '    {nestedHelper(2)}',
  '  </div>',
  ')',
].join('\n'))

check('嵌套 JSX、属性表达式与文本撇号同时存在时，两个引用都不丢', () => {
  const reason = guard({
    name: 'apply_patch',
    arguments: {
      input: [
        '*** Begin Patch',
        '*** Update File: src/nested-tsx.tsx',
        '@@',
        '-export function nestedHelper(x: number) {',
        '+export function nestedHelperV2(x: number) {',
        '*** End Patch',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-06/)
  assert.match(reason, /nested-user\.tsx/)
})

seed('src/guard-view.tsx', [
  'export function load(client: any, x: string) {',
  '  const clean = validate(x)',
  '  return client.get("/x", { retries: 3, timeout: 1000, clean })',
  '}',
].join('\n'))

check('.tsx 的校验与重试/超时退化同样被 CHANGE-03/04 拦住', () => {
  const noGuard = guard({
    name: 'write',
    arguments: {
      file_path: 'src/guard-view.tsx',
      content: 'export function load(client: any, x: string) {\n  return client.get("/x", { clean: x })\n}\n',
    },
  })
  assert.ok(noGuard, '.tsx 删掉校验/重试应被拒绝')
  assert.match(noGuard, /CHANGE-0[234]/)
})

seed('src/quoted-retry.js', [
  'const cfg = { "retry": 3, "timeout": 1000 }',
  'export function read() {',
  '  return cfg',
  '}',
].join('\n'))

check('引号键里的 retry/timeout 被删除，按 CHANGE-04 拦截', () => {
  // 引号键是真实配置名，不能被当成普通字符串整段剥离。
  const reason = guard({
    name: 'write',
    arguments: {
      file_path: 'src/quoted-retry.js',
      content: [
        'const cfg = {}',
        'export function read() {',
        '  return cfg',
        '}',
      ].join('\n'),
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-04/)
})

seed('src/quoted-retry.py', [
  'CFG = {"retry": 3, "timeout": 1000}',
  'def read():',
  '    return CFG',
].join('\n'))

check('Python 字典的引号键同样计入 CHANGE-04', () => {
  const reason = guard({
    name: 'write',
    arguments: {
      file_path: 'src/quoted-retry.py',
      content: 'CFG = {}\ndef read():\n    return CFG\n',
    },
  })
  assert.ok(reason)
  assert.match(reason, /CHANGE-04/)
})

check('字符串值/三元里的 retry 不被当成键（不误伤）', () => {
  // 非键位（前一个有效字符不是 `{` / `,`）仍按字符串剥离，删掉不判退化。
  seed('src/quoted-values.js', [
    'export const pick = flag => (flag ? "retry" : "timeout")',
    'const label = "retry: 3"',
    'export const describe = () => label',
  ].join('\n'))
  assert.equal(guard({
    name: 'write',
    arguments: {
      file_path: 'src/quoted-values.js',
      content: [
        'export const pick = flag => flag',
        'export const describe = () => "ok"',
      ].join('\n'),
    },
  }), undefined)
})

console.log('\n# 角色放行（isHuman）：CHANGE-01～05 对「人」不拦，CHANGE-06 照拦')

const humanGuard = createChangeGuard({ projectRoot: () => root, mode: 'all', trace: createTrace(), isHuman: () => true })

check('isHuman=true：shell 删测试文件（CHANGE-01）放行', () => {
  assert.equal(humanGuard({ name: 'bash', arguments: { command: 'rm -f src/app.test.js' } }), undefined)
})

check('isHuman 没传/为 false：同一条仍按 CHANGE-01 拒（默认行为不变）', () => {
  assert.match(String(bash('rm -f src/app.test.js')), /CHANGE-01/)
})

check('isHuman=true：CHANGE-03 词频软门放行', () => {
  seed('src/human-soft.js', [
    'const clean = validate(input)',
    'const safe = sanitize(clean)',
    'export function run(input) {',
    '  return safe',
    '}',
  ].join('\n'))
  assert.equal(humanGuard({
    name: 'write',
    arguments: {
      file_path: 'src/human-soft.js',
      content: 'const clean = input\nconst safe = clean\nexport function run(input) {\n  return safe\n}\n',
    },
  }), undefined)
})

check('isHuman=true：CHANGE-06（删掉的导出仍被引用，确定性事实）照拦', () => {
  const reason = humanGuard({
    name: 'edit',
    arguments: {
      file_path: 'src/helper.js',
      old_string: 'export function helper(x) {',
      new_string: 'export function helperV2(x) {',
    },
  })
  assert.ok(reason, 'CHANGE-06 必须仍然拒绝')
  assert.match(reason, /CHANGE-06/)
})

console.log(`\n${passed} checks passed`)
