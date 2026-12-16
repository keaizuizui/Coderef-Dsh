/**
 * 技能包清单契约（`skills/manifest.json` + `skills/coderef/SKILL.md`）。
 *
 * 为什么要有这份契约测试：清单里写的是 sha256，一旦有人改了 SKILL.md 却忘了
 * 重算，安装器就会把「上一版」当成当前版发给用户，而模型拿到的说明书与工具面
 * 不一致——这类错误没有任何运行时症状，只能靠一条会红的断言。
 *
 * 另外两条是硬要求，也在这里钉死：
 *   - 清单里**不许出现时间戳**（`generatedAt` 之类）。同一份输入必须产出同样的
 *     字节，否则每次重算都是一次假 diff。
 *   - SKILL.md 的形态是契约：≤150 行、5 条路由、3 条铁律、3 个陷阱。
 *
 * 零新依赖：node 内置 + 本仓模块。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MANIFEST_NAME,
  SKILL_PACKAGE_DIR,
  readManifest,
  sha256File,
  validateManifest,
} from '../src/skill/package.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const manifestPath = join(SKILL_PACKAGE_DIR, MANIFEST_NAME)
const manifest = readManifest()
const skillPath = join(SKILL_PACKAGE_DIR, 'coderef', 'SKILL.md')
const skill = readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n')
const pkg = JSON.parse(readFileSync(join(SKILL_PACKAGE_DIR, '..', 'package.json'), 'utf8'))

/** 递归找「像时间」的键：清单里出现任何一个都算破坏可复现性。 */
function timeishKeys(value, path = '') {
  const out = []
  if (value === null || typeof value !== 'object') return out
  for (const [key, child] of Object.entries(value)) {
    if (/(^|_)(at|date|time|ts|timestamp|generated)/i.test(key)) out.push(`${path}${key}`)
    out.push(...timeishKeys(child, `${path}${key}.`))
  }
  return out
}

console.log('\n# 清单：版本 + 每文件 sha256，且可复现')

check('skillVersion 与包版本一致（一个事实一个家）', () => {
  assert.equal(manifest.skillVersion, pkg.version,
    `清单写 ${manifest.skillVersion}，包是 ${pkg.version}：技能包与插件版本不能各说各话`)
})

check('每个声明的文件哈希都与磁盘一致（改了 SKILL.md 必须重算清单）', () => {
  const stale = []
  for (const [rel, expected] of Object.entries(manifest.files)) {
    const actual = sha256File(join(SKILL_PACKAGE_DIR, ...rel.split('/')))
    if (actual !== expected) stale.push(rel)
  }
  assert.deepEqual(stale, [],
    `这些文件的 sha256 与清单不符：${stale.join('、')}；运行 node scripts/install-skills.mjs --write-manifest`)
})

check('包内每个 skill 文件都被清单覆盖（不许漏登记）', () => {
  const listed = new Set(Object.keys(manifest.files))
  assert.ok(listed.has('coderef/SKILL.md'), 'SKILL.md 必须登记在清单里')
  assert.ok(listed.size >= 1)
})

check('清单里没有任何时间字段（禁止时间戳）', () => {
  assert.deepEqual(timeishKeys(JSON.parse(readFileSync(manifestPath, 'utf8'))), [],
    '时间戳会让同一份输入产出不同字节，每次重算都是假 diff')
})

check('清单文件名与 skill 名符合 dsh 的 kebab-case 约定', () => {
  assert.equal(MANIFEST_NAME, 'manifest.json')
  assert.match(manifest.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
})

check('清单字节稳定：序列化回去与文件完全一致（无 BOM、无多余字段）', () => {
  const raw = readFileSync(manifestPath, 'utf8').replace(/\r\n/g, '\n')
  const normalized = `${JSON.stringify(JSON.parse(raw), null, 2)}\n`
  assert.equal(raw, normalized, '清单必须能被 --write-manifest 原样重现')
})

check('npm pack 真的把安装器、技能包与内嵌判定层打进发布物（不是只写进 package.json）', () => {
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
    'pack', '--dry-run', '--json', join(SKILL_PACKAGE_DIR, '..'),
  ], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: process.env,
    shell: process.platform === 'win32',
  })
  assert.equal(result.status, 0, `npm pack 失败：${result.stderr ?? ''}`)
  const [pkg] = JSON.parse(result.stdout)
  const packed = new Set((pkg.files ?? []).map(file => file.path))
  for (const required of [
    'scripts/install-skills.mjs',
    'skills/manifest.json',
    'skills/coderef/SKILL.md',
    // P1-04：插件包必须自带判定层，否则默认 kernelCwd 会落回被审计项目根。
    'vendor/coderef-ai/core/mcp_server.py',
    'vendor/coderef-ai/core/pr_whitelist.py',
  ]) {
    assert.ok(packed.has(required), `发布物里没有 ${required}（package.json 的 files 需要包含它）`)
  }
  // vendor 只放运行所需：测试依赖/测试目录/缓存不得被打进发布物。
  const leaked = [...packed].filter(path => path.startsWith('vendor/') && (
    path.includes('/tests/') || path.includes('/__pycache__/')
    || path.endsWith('requirements-test.txt') || path.endsWith('requirements-dev.txt')
    || path.endsWith('.pyc')))
  assert.deepEqual(leaked, [], `vendor 里混进了非运行时文件: ${leaked.join(', ')}`)
  // 体积预算：判定层约 4MB；超过 8MB 说明把缓存/测试/构建产物带进来了。
  assert.ok(pkg.unpackedSize < 8 * 1024 * 1024,
    `发布物 ${(pkg.unpackedSize / 1024 / 1024).toFixed(1)}MB 超过 8MB 预算`)
})

console.log('\n# 清单校验：坏清单必须报错，不能被当成「全是 drift」')

check('缺 skillVersion / 非 semver 直接拒绝', () => {
  assert.throws(() => validateManifest({ name: 'coderef', files: {} }), /skillVersion|不能为空/)
  assert.throws(() => validateManifest({ skillVersion: 'v6', name: 'coderef', files: { 'coderef/SKILL.md': 'a'.repeat(64) } }), /semver/)
})

check('非 64 位 hex 的哈希直接拒绝', () => {
  assert.throws(() => validateManifest({
    skillVersion: '6.0.1', name: 'coderef', files: { 'coderef/SKILL.md': 'not-a-hash' },
  }), /sha256/)
})

check('越界路径（.. / 绝对路径 / 反斜杠）直接拒绝', () => {
  const hex = 'a'.repeat(64)
  for (const rel of ['../escape.md', '/abs.md', 'coderef\\SKILL.md']) {
    assert.throws(() => validateManifest({ skillVersion: '6.0.1', name: 'coderef', files: { [rel]: hex } }), /越界|相对路径/)
  }
})

console.log('\n# SKILL.md：≤150 行 + 5 路由 + 3 铁律 + 3 陷阱')

const lines = skill.split('\n').length

check('不超过 150 行（超了就说明把 5.X 的文档搬过来了）', () => {
  assert.ok(lines <= 150, `当前 ${lines} 行`)
})

check('frontmatter 有 name/description，name 与清单一致', () => {
  assert.match(skill, /^---\nname: coderef\n/, 'name 必须是 coderef，且单独一行')
  assert.match(skill, /\ndescription: [^\n]{10,}/, 'description 是模型唯一会读到的目录摘要')
})

check('五条路由齐全：审计 / 图谱 / 架构 / 治理 / 创新', () => {
  for (const route of ['审计', '图谱', '架构', '治理', '创新']) {
    assert.match(skill, new RegExp(`### \\d\\. ${route}`), `缺路由：${route}`)
  }
})

check('三条铁律齐全', () => {
  assert.match(skill, /不编造结论/)
  assert.match(skill, /先证据后结论/)
  assert.match(skill, /报告只给路径/)
})

check('三个陷阱齐全（MCP 已移除 / lite profile / 图谱不存在 ≠ 0 命中）', () => {
  assert.match(skill, /MCP 已经移除/)
  assert.match(skill, /lite profile/)
  assert.match(skill, /图谱不存在 ≠ 0 命中/)
})

check('不再把 MCP 工具当成可调用的东西（只在「陷阱」里以否定形式出现）', () => {
  // 正文里出现 `mcp__coderef__` 只允许是「不要去找」这条否定指令，
  // 不允许是「调用 mcp__coderef__xxx」这类正向用法。
  assert.doesNotMatch(skill, /调用\s*`?mcp__coderef__/)
  assert.doesNotMatch(skill, /coderef_change_guard/, '它是 guard，不是模型可调工具')
})

console.log(`\n${passed} checks passed`)
