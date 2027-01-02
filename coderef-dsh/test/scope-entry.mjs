/**
 * `scripts/scope-entry.mjs`（R4：`coderef_scope` 的人侧写入口）端到端测试。
 *
 * 真跑 CLI（spawn node 脚本），在临时项目根里走完 add → list → verify → remove，
 * 并钉住：
 *   - 落盘形状与内核 core/scope.py 同源：{version:1, rules:[{kind,pattern,reason,added_by,added_at}]}；
 *   - pattern 归一（反斜杠→/、去首尾 /）；同 kind+pattern 不重复写；
 *   - 生效回执：排除/保留数、按工具口径、每条规则命中数、0 命中规则告警、可疑误伤（同名保留文件）；
 *   - 坏参数非零退出（64）、目标不存在 65、verify 发现问题 1、文件损坏拒绝覆盖 1；
 *   - --dry-run 不落盘。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'scope-entry.mjs')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** @param {string[]} args */
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-scope-entry-'))
  mkdirSync(join(root, 'src', 'gen'), { recursive: true })
  mkdirSync(join(root, 'src', 'app'), { recursive: true })
  mkdirSync(join(root, 'web'), { recursive: true })
  writeFileSync(join(root, 'src', 'app', 'main.py'), 'print(1)\n', 'utf8')
  writeFileSync(join(root, 'src', 'app', 'dup.js'), 'export const ok = 1\n', 'utf8')
  writeFileSync(join(root, 'src', 'gen', 'dup.js'), 'export const generated = 1\n', 'utf8')
  writeFileSync(join(root, 'web', 'index.ts'), 'export const x = 1\n', 'utf8')
  writeFileSync(join(root, 'README.md'), '# docs are not code files\n', 'utf8')
  return root
}
const scopePath = root => join(root, '.coderef', 'scope.json')
const readScope = root => JSON.parse(readFileSync(scopePath(root), 'utf8'))

const root = makeProject()
process.on('exit', () => rmSync(root, { recursive: true, force: true }))

console.log('\n# scope-entry：参数与空状态（只读安全）')

check('未知命令 / 缺 pattern / 缺 --kind / 非法 kind / 未知参数 / 根不存在 → 非零退出 64', () => {
  assert.equal(run([]).code, 64)
  assert.equal(run(['bogus']).code, 64)
  assert.equal(run(['add', '--kind', 'exclude_glob', '--root', root]).code, 64)
  assert.equal(run(['add', 'src/gen/**', '--root', root]).code, 64, 'add 必须显式 --kind')
  const badKind = run(['add', 'src/gen/**', '--kind', 'bogus', '--root', root])
  assert.equal(badKind.code, 64)
  assert.match(badKind.stderr, /exclude_glob \/ include_override \/ ignore_lib/)
  assert.equal(run(['add', 'src/gen/**', '--kind', 'exclude_glob', '--nope', 'x', '--root', root]).code, 64)
  assert.equal(run(['list', '--root', join(root, 'missing-dir')]).code, 64)
  assert.equal(run(['add', '**', '--kind', 'exclude_glob', '--root', root]).code, 64, '拒绝全通配规则')
  assert.equal(existsSync(scopePath(root)), false, '坏参数不该落盘')
})

check('空项目：list/verify 只读、不创建 scope.json；counts 全 0', () => {
  const list = run(['list', '--root', root])
  assert.equal(list.code, 0)
  assert.match(list.stdout, /还没有配置任何规则/)
  const asJson = run(['list', '--json', '--root', root])
  assert.equal(asJson.code, 0)
  const parsed = JSON.parse(asJson.stdout)
  assert.equal(parsed.version, 1)
  assert.deepEqual(parsed.rules, [])
  assert.deepEqual(parsed.counts, { exclude_glob: 0, include_override: 0, ignore_lib: 0 })
  assert.equal(parsed.scope_path.endsWith('.coderef\\scope.json') || parsed.scope_path.endsWith('.coderef/scope.json'), true)

  const verify = run(['verify', '--root', root])
  assert.equal(verify.code, 0)
  // 代码文件 4 个（.py/.js/.jsx/.ts/.tsx 里的 4 个文件）；README.md 不算代码文件
  assert.match(verify.stdout, /代码文件 4 个，排除 0 个，保留 4 个/)
  assert.equal(existsSync(scopePath(root)), false)
})

console.log('\n# scope-entry：add → 落盘形状 + 生效回执')

check('add exclude_glob：pattern 归一（反斜杠→/、去首尾 /）、JSON 落盘形状对齐 scope.py', () => {
  const res = run([
    'add', '\\src\\gen\\**\\', '--kind', 'exclude_glob',
    '--reason', '构建产物不是手写代码', '--root', root, '--by', 'tester',
  ])
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /已新增规则：exclude_glob src\/gen\/\*\*/)
  assert.match(res.stdout, /生效回执：代码文件 4 个，排除 1 个，保留 3 个/)

  const data = readScope(root)
  assert.deepEqual(Object.keys(data), ['version', 'rules'])
  assert.equal(data.version, 1)
  assert.equal(data.rules.length, 1)
  const rule = data.rules[0]
  assert.deepEqual(Object.keys(rule).sort(), ['added_at', 'added_by', 'kind', 'pattern', 'reason'])
  assert.equal(rule.kind, 'exclude_glob')
  assert.equal(rule.pattern, 'src/gen/**')
  assert.equal(rule.reason, '构建产物不是手写代码')
  assert.equal(rule.added_by, 'tester')
  assert.match(rule.added_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
})

check('同 kind+pattern 重复 add：不重复写、不改文件、退出 0', () => {
  const before = readFileSync(scopePath(root), 'utf8')
  const res = run(['add', 'src/gen/**', '--kind', 'exclude_glob', '--root', root])
  assert.equal(res.code, 0)
  assert.match(res.stdout, /规则已存在，不重复写入/)
  assert.equal(readFileSync(scopePath(root), 'utf8'), before)
})

check('add include_override：验证 include_override 优先找回；可疑误伤（同名保留文件）被报出', () => {
  const res = run(['add', 'src/**', '--kind', 'exclude_glob', '--reason', '整个 src', '--root', root])
  assert.equal(res.code, 0, res.stderr)
  // src/gen/dup.js + src/app/{main.py,dup.js}? 先看 add 'src/**' 的即时回执：排除 src/gen/dup.js + src/app/*。
  const override = run(['add', 'src/app/**', '--kind', 'include_override', '--reason', 'app 是手写源码', '--root', root])
  assert.equal(override.code, 0, override.stderr)
  // 注意上一个 add 的回执已把 src/app 也算了进去；此时再复算：
  const verify = run(['verify', '--json', '--root', root])
  assert.equal(verify.code, 0, verify.stdout + verify.stderr)
  const receipt = JSON.parse(verify.stdout)
  // 排除：src/gen/dup.js 1 个；保留：src/app/main.py、src/app/dup.js、web/index.ts 3 个
  assert.equal(receipt.total_files, 4)
  assert.equal(receipt.excluded_files, 1)
  assert.equal(receipt.kept_files, 3)
  assert.deepEqual(receipt.sample_excluded, ['src/gen/dup.js'])
  assert.deepEqual(receipt.by_tool, { audit: 1, graph: 1, sca: 1 })
  // 可疑误伤：被排除的 dup.js 与保留的 src/app/dup.js 同名 → 提醒确认
  assert.deepEqual(receipt.suspicious, ['src/gen/dup.js'])
  assert.equal(receipt.suspicious_count, 1)
  // 每条规则命中：include_override 命中 2 个 app 文件；两条 exclude 均计入「考虑找回后的净排除」
  const hits = Object.fromEntries(receipt.rule_hits.map(hit => [`${hit.kind} ${hit.pattern}`, hit.matched]))
  assert.equal(hits['include_override src/app/**'], 2)
  assert.equal(hits['exclude_glob src/gen/**'], 1)
  assert.equal(hits['exclude_glob src/**'], 1)
  assert.deepEqual(receipt.unmatched_rules, [])
})

console.log('\n# scope-entry：list / verify / remove')

check('list 人读 + --json：3 条规则、分类计数正确', () => {
  const human = run(['list', '--root', root])
  assert.equal(human.code, 0)
  assert.match(human.stdout, /共 3 条：exclude_glob 2，ignore_lib 0，include_override 1/)
  assert.match(human.stdout, /- exclude_glob src\/gen\/\*\*（构建产物不是手写代码）/)
  assert.match(human.stdout, /- include_override src\/app\/\*\*（app 是手写源码）/)
  const asJson = JSON.parse(run(['list', '--json', '--root', root]).stdout)
  assert.deepEqual(asJson.counts, { exclude_glob: 2, include_override: 1, ignore_lib: 0 })
  assert.equal(asJson.rules.length, 3)
})

check('verify 人读：给出每条规则命中与可疑误伤；0 命中规则让 verify 非零退出', () => {
  const verify = run(['verify', '--root', root])
  assert.equal(verify.code, 0)
  assert.match(verify.stdout, /\[exclude_glob\] src\/gen\/\*\* → 1 个文件/)
  assert.match(verify.stdout, /可疑误伤（与保留文件同名 1 个）/)
  assert.match(verify.stdout, /校验通过/)

  const dead = run(['add', 'nope/**', '--kind', 'ignore_lib', '--reason', '试一条打不中的', '--root', root])
  assert.equal(dead.code, 0)
  assert.match(dead.stdout, /没有排除任何文件/)
  const afterDead = run(['verify', '--root', root])
  assert.equal(afterDead.code, 1, '0 命中规则应让 verify 报问题')
  assert.match(afterDead.stderr, /规则未命中任何文件：ignore_lib nope\/\*\*/)
  assert.equal(run(['remove', 'nope/**', '--kind', 'ignore_lib', '--root', root]).code, 0)
  assert.equal(run(['verify', '--root', root]).code, 0)
})

check('remove：kind 不匹配 → 65；删除成功 → 0 且落盘更新；再删 → 65', () => {
  const mismatch = run(['remove', 'src/app/**', '--kind', 'exclude_glob', '--root', root])
  assert.equal(mismatch.code, 65)
  assert.match(mismatch.stderr, /没有匹配的规则/)

  const ok = run(['remove', 'src/app/**', '--kind', 'include_override', '--root', root])
  assert.equal(ok.code, 0, ok.stderr)
  assert.match(ok.stdout, /已删除 1 条规则/)
  assert.match(ok.stdout, /剩余 2 条/)
  const after = readScope(root)
  assert.equal(after.rules.length, 2)
  assert.equal(after.rules.some(rule => rule.kind === 'include_override'), false)

  assert.equal(run(['remove', 'src/app/**', '--kind', 'include_override', '--root', root]).code, 65)
})

console.log('\n# scope-entry：--dry-run 与损坏文件保护')

check('add/remove --dry-run 只打印不落盘', () => {
  const before = readFileSync(scopePath(root), 'utf8')
  const dryAdd = run(['add', 'dist/**', '--kind', 'exclude_glob', '--reason', 'dry', '--root', root, '--dry-run'])
  assert.equal(dryAdd.code, 0, dryAdd.stderr)
  assert.match(dryAdd.stdout, /【dry-run】不会落盘/)
  assert.match(dryAdd.stdout, /将新增规则/)
  assert.equal(readFileSync(scopePath(root), 'utf8'), before, 'dry-run add 不得改文件')

  const dryRemove = run(['remove', 'src/gen/**', '--kind', 'exclude_glob', '--root', root, '--dry-run'])
  assert.equal(dryRemove.code, 0, dryRemove.stderr)
  assert.match(dryRemove.stdout, /将删除 1 条规则/)
  assert.equal(readFileSync(scopePath(root), 'utf8'), before, 'dry-run remove 不得改文件')
})

check('损坏的 scope.json：list/verify/add/remove 都非零退出，add 不覆盖原文件', () => {
  const brokenRoot = makeProject()
  mkdirSync(join(brokenRoot, '.coderef'), { recursive: true })
  writeFileSync(scopePath(brokenRoot), '{ not json', 'utf8')
  try {
    assert.equal(run(['list', '--root', brokenRoot]).code, 1)
    assert.equal(run(['verify', '--root', brokenRoot]).code, 1)
    const add = run(['add', 'src/gen/**', '--kind', 'exclude_glob', '--root', brokenRoot])
    assert.equal(add.code, 1)
    assert.match(add.stderr, /拒绝覆盖/)
    assert.equal(readFileSync(scopePath(brokenRoot), 'utf8'), '{ not json', '损坏文件不得被覆盖')
    assert.equal(run(['remove', 'src/gen/**', '--root', brokenRoot]).code, 1)
  } finally {
    rmSync(brokenRoot, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed\n`)
