/** 左侧配置页存储：白名单、四态显示、坏文件兜底与原子写入。 */
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { EDITABLE_KEYS, STATE_KEYS, readSettings, settingsPathOf, validateEditable, writeSettings } from '../src/config-store.js'

const files = new Map()
const dirs = new Set()
const fs = {
  readFileSync: (p) => {
    if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return files.get(p)
  },
  writeFileSync: (p, text) => { files.set(p, text) },
  renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  mkdirSync: (d) => { dirs.add(d) },
}
const root = 'C:/fake-project'
const path = settingsPathOf(root)

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

check('白名单只有三个键，与配置页一致', () => {
  assert.deepEqual([...EDITABLE_KEYS], ['confirm', 'auditAuto', 'hiddenStates'])
  assert.deepEqual([...STATE_KEYS], ['audit', 'report', 'governance', 'innovation'])
})

check('没有文件时返回默认值，不抛异常', () => {
  assert.deepEqual(readSettings(root, { fs }), {
    confirm: 'auto', auditAuto: 'auto', hiddenStates: [], source: 'default', warnings: [],
  })
})

check('坏 JSON 不冒充已配置', () => {
  files.set(path, '{ not json')
  const r = readSettings(root, { fs })
  assert.equal(r.source, 'default')
  assert.equal(r.warnings.length, 1)
  files.clear()
})

check('保存 confirm / auditAuto / hiddenStates 后可读回', () => {
  const saved = writeSettings(root, {
    confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit', 'innovation'],
  }, { fs })
  assert.equal(saved.confirm, 'review')
  assert.equal(saved.auditAuto, 'manual')
  assert.deepEqual(saved.hiddenStates, ['audit', 'innovation'])
  const read = readSettings(root, { fs })
  assert.deepEqual(read.hiddenStates, ['audit', 'innovation'])
})

check('只写白名单键，未知键直接拒绝', () => {
  assert.equal(validateEditable({ projectRoot: 'x' }).ok, false)
  assert.equal(validateEditable({ confirm: 'review', extra: 1 }).ok, false)
})

check('非法 confirm / auditAuto 拒绝而不是静默回退默认', () => {
  assert.equal(validateEditable({ confirm: 'whatever' }).ok, false)
  assert.equal(validateEditable({ auditAuto: 'sometimes' }).ok, false)
  assert.equal(validateEditable({ confirm: 'strict', auditAuto: 'auto' }).ok, true)
})

check('hiddenStates 只接受四态 key，不接受路径或未知态', () => {
  assert.equal(validateEditable({ hiddenStates: ['audit', '../etc'] }).ok, false)
  const ok = validateEditable({ hiddenStates: ['report', 'governance', 'report'] })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.patch.hiddenStates, ['report', 'governance'])
})

check('写入是原子 rename，不留临时文件', () => {
  assert.equal(files.has(path), true)
  assert.equal([...files.keys()].filter(k => k.includes('.tmp-')).length, 0)
  assert.equal(dirs.has(dirname(path)), true)
})

check('空项目根拒绝写盘', () => {
  assert.throws(() => writeSettings('', { confirm: 'review' }, { fs }), /项目根/)
})

console.log(`\n${passed} checks passed`)
