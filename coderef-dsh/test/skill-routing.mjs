/**
 * 技能路由纪律（Koin 的 SKILL.md 只做路由 + references 二级文档）。
 *
 * 钉住：
 *   1. SKILL.md 只做路由：细则下沉 references，编号解释只有一处；
 *   2. references/index.md 的查找顺序与文件清单真实存在；
 *   3. 清单覆盖 references 子目录（多文件 sha256，不许漏登记）；
 *   4. 目标根里多出来的手写文件被判 unmanaged，而不是被清单静默吞掉。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  LOCK_NAME,
  MANIFEST_NAME,
  SKILL_PACKAGE_DIR,
  inspectInstall,
  listSkillFiles,
  readManifest,
  sha256File,
} from '../src/skill/package.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const skill = readFileSync(join(SKILL_PACKAGE_DIR, 'coderef', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')
const manifest = readManifest()
const referenceNames = ['index.md', 'rules.md', 'probe.md', 'governance.md', 'asset.md']
const refDir = join(SKILL_PACKAGE_DIR, 'coderef', 'references')

console.log('\n# SKILL.md 只做路由')

check('每条路由都指向一篇 reference，而不是把细则抄在正文', () => {
  for (const name of ['probe.md', 'governance.md', 'asset.md', 'rules.md', 'index.md']) {
    assert.match(skill, new RegExp(`references/${name.replace('.', '\\.')}`), `缺 ${name} 的指路`)
  }
})

check('编号解释只在一处：正文不内联规则表', () => {
  assert.doesNotMatch(skill, /PARAM-EXEC-01/, '参数判据编号不该抄进 SKILL.md')
  assert.doesNotMatch(skill, /CHANGE-0\d/, 'CHANGE 编号不该抄进 SKILL.md')
  const rules = readFileSync(join(refDir, 'rules.md'), 'utf8')
  assert.match(rules, /CHANGE-0n/)
  assert.match(rules, /PARAM-EXEC-01/)
})

check('版本门槛与「每次会话只提一次」写进了路由文件', () => {
  assert.match(skill, /版本门槛/)
  assert.match(skill, /只提议一次|只提一次|一次/)
  assert.match(skill, /拒绝后本会话不再提|拒绝即沉默/)
})

console.log('\n# references：查找顺序与文件真实存在')

check('五篇 reference 都在磁盘上', () => {
  for (const name of referenceNames) {
    const text = readFileSync(join(refDir, name), 'utf8')
    assert.ok(text.trim().length > 100, `${name} 内容过短，像是占位`)
  }
})

check('index.md 给出可执行的查找顺序（先 rules，再按路由）', () => {
  const index = readFileSync(join(refDir, 'index.md'), 'utf8')
  assert.match(index, /先读 `rules\.md`/)
  assert.match(index, /probe\.md/)
  assert.match(index, /维护纪律/)
  assert.match(index, /--write-manifest/)
})

check('每篇 reference 都不超过 150 行（否则等于把文档搬进来）', () => {
  for (const name of referenceNames) {
    const lines = readFileSync(join(refDir, name), 'utf8').split('\n').length
    assert.ok(lines <= 150, `${name} 有 ${lines} 行`)
  }
})

console.log('\n# 清单：多文件 sha256 与新增子目录')

check('清单覆盖 coderef/ 下每个文件（含 references 子目录）', () => {
  const listed = new Set(Object.keys(manifest.files))
  const onDisk = listSkillFiles(SKILL_PACKAGE_DIR, 'coderef')
  for (const rel of onDisk) {
    assert.ok(listed.has(rel), `${rel} 没登记进清单`)
  }
  for (const name of referenceNames) {
    assert.ok(`coderef/references/${name}` in manifest.files, `references/${name} 缺清单条目`)
  }
})

check('清单里的哈希与磁盘一致', () => {
  for (const [rel, expected] of Object.entries(manifest.files)) {
    assert.equal(sha256File(join(SKILL_PACKAGE_DIR, ...rel.split('/'))), expected, `${rel} 哈希不符`)
  }
})

check('装好之后是 clean（多文件安装不误报）', () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-skill-multi-'))
  const target = join(root, '.dsh', 'skills')
  for (const rel of Object.keys(manifest.files)) {
    const file = join(target, ...rel.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, readFileSync(join(SKILL_PACKAGE_DIR, ...rel.split('/'))))
  }
  const lock = { skillVersion: manifest.skillVersion, files: {} }
  for (const rel of Object.keys(manifest.files)) lock.files[rel] = sha256File(join(target, ...rel.split('/')))
  writeFileSync(join(target, LOCK_NAME), JSON.stringify(lock, null, 2))
  const inspection = inspectInstall({ packageDir: SKILL_PACKAGE_DIR, root: target })
  assert.equal(inspection.state, 'clean')
})

check('目标根里手写的 reference 被判 unmanaged（新子目录不许被静默吞掉）', () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-skill-unmanaged-'))
  const target = join(root, '.dsh', 'skills')
  for (const rel of Object.keys(manifest.files)) {
    const file = join(target, ...rel.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, readFileSync(join(SKILL_PACKAGE_DIR, ...rel.split('/'))))
  }
  const handwritten = join(target, 'coderef', 'references', 'team-notes.md')
  writeFileSync(handwritten, '# 团队自己的笔记\n')
  const inspection = inspectInstall({ packageDir: SKILL_PACKAGE_DIR, root: target })
  assert.equal(inspection.state, 'unmanaged')
  assert.ok(inspection.unmanaged.includes('coderef/references/team-notes.md'))
})

check('清单文件名与版本仍由同一份事实提供', () => {
  assert.equal(MANIFEST_NAME, 'manifest.json')
  assert.match(manifest.skillVersion, /^\d+\.\d+\.\d+$/)
})

console.log(`\n${passed} checks passed`)
