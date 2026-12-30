/**
 * 负向知识不可复活 + 撤回只能人做（P2，吸收 ClearAI 的 refuted/retracted 黏性）。
 *
 * 被停用（disabled）的误报登记是人做过的判断「这条判据不再成立」。之后若再
 * 新增同靶子的条目（同指纹 / 同文件+规则 / 同规则），就等于把人的停用决定
 * 默默推翻。`disabledRevivedBy` 抓到这种「静默复活」，`fp-entry` 的 commit
 * 据此拒绝新增，要求人显式复核。
 *
 * 同时验证：撤回（disable）只由人跑脚本；没有自动改回 active 的路径。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { disabledRevivedBy, writeFpStore } from '../src/report/fp-store.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const disabledOcc = {
  id: 'fp-disabled-1', kind: 'occurrence', rule_id: 'SEC-001',
  fingerprint: 'a1b2c3d4e5f60708', file: 'src/a.js',
  status: 'disabled', disabled_at: '2026-12-20T00:00:00.000Z', disabled_reason: '判据已修，不再适用',
}
const disabledFile = {
  id: 'fp-disabled-2', kind: 'file', rule_id: 'SEC-002', file: 'src/b.js',
  status: 'disabled', disabled_reason: '这个文件已整体豁免',
}
const disabledRule = {
  id: 'fp-disabled-3', kind: 'rule', rule_id: 'SEC-003',
  status: 'disabled', disabled_reason: '这条规则误报率过高，已下线',
}

console.log('\n# disabledRevivedBy：同靶新条目 → 抓出被停用那条')

check('occurrence：同指纹 → 命中被停用条目', () => {
  const revived = disabledRevivedBy([disabledOcc], { kind: 'occurrence', rule_id: 'SEC-001', fingerprint: 'a1b2c3d4e5f60708', file: 'src/a.js' })
  assert.equal(revived?.id, 'fp-disabled-1')
})

check('occurrence：指纹不同 → 不是同一靶，不命中', () => {
  const revived = disabledRevivedBy([disabledOcc], { kind: 'occurrence', rule_id: 'SEC-001', fingerprint: 'ffffffffffffffff', file: 'src/a.js' })
  assert.equal(revived, null)
})

check('file：同文件同规则 → 命中', () => {
  const revived = disabledRevivedBy([disabledFile], { kind: 'file', rule_id: 'SEC-002', file: 'src/b.js' })
  assert.equal(revived?.id, 'fp-disabled-2')
})

check('rule：同规则 → 命中', () => {
  const revived = disabledRevivedBy([disabledRule], { kind: 'rule', rule_id: 'SEC-003' })
  assert.equal(revived?.id, 'fp-disabled-3')
})

check('不同规则 → 不命中（不同靶子）', () => {
  const revived = disabledRevivedBy([disabledRule], { kind: 'rule', rule_id: 'SEC-004' })
  assert.equal(revived, null)
})

console.log('\n# HIGH-1：宽口径停用条目（rule / file）挡住同范围的新 occurrence')

check('occurrence 候选撞上已停用的同规则 rule 条目 → 视为复活', () => {
  const revived = disabledRevivedBy(
    [disabledRule],
    { kind: 'occurrence', rule_id: 'SEC-003', file: 'src/c.js', fingerprint: '0123456789abcdef' },
  )
  assert.equal(revived?.id, 'fp-disabled-3')
  assert.equal(revived?.disabled_reason, disabledRule.disabled_reason)
})

check('occurrence 候选撞上已停用的不同规则 rule 条目 → 不命中', () => {
  const revived = disabledRevivedBy(
    [disabledRule],
    { kind: 'occurrence', rule_id: 'SEC-004', file: 'src/c.js', fingerprint: '0123456789abcdef' },
  )
  assert.equal(revived, null)
})

check('occurrence 候选撞上已停用的同文件同规则 file 条目 → 视为复活', () => {
  const revived = disabledRevivedBy(
    [disabledFile],
    { kind: 'occurrence', rule_id: 'SEC-002', file: 'src/b.js', fingerprint: '0123456789abcdef' },
  )
  assert.equal(revived?.id, 'fp-disabled-2')
})

check('occurrence 候选撞上已停用的同文件、rule_id 为空的 file 条目 → 视为复活', () => {
  const rulelessFile = { ...disabledFile, id: 'fp-disabled-4', rule_id: '' }
  const revived = disabledRevivedBy(
    [rulelessFile],
    { kind: 'occurrence', rule_id: 'SEC-777', file: 'src/b.js', fingerprint: '0123456789abcdef' },
  )
  assert.equal(revived?.id, 'fp-disabled-4')
})

check('occurrence 候选与已停用 file 条目规则/文件不同 → 不命中', () => {
  assert.equal(
    disabledRevivedBy([disabledFile], { kind: 'occurrence', rule_id: 'SEC-999', file: 'src/b.js', fingerprint: '0123456789abcdef' }),
    null,
  )
  assert.equal(
    disabledRevivedBy([disabledFile], { kind: 'occurrence', rule_id: 'SEC-002', file: 'src/other.js', fingerprint: '0123456789abcdef' }),
    null,
  )
})

console.log('\n# 只有 disabled 算「被停用」；active / expired 不算')

check('active 条目不会被当作「被停用」', () => {
  const active = { ...disabledOcc, id: 'fp-active', status: 'active' }
  assert.equal(disabledRevivedBy([active], { kind: 'occurrence', rule_id: 'SEC-001', fingerprint: 'a1b2c3d4e5f60708', file: 'src/a.js' }), null)
})

check('expired 条目不算「被停用」（过期不是人停用）', () => {
  const expired = { ...disabledOcc, id: 'fp-expired', status: 'expired' }
  assert.equal(disabledRevivedBy([expired], { kind: 'occurrence', rule_id: 'SEC-001', fingerprint: 'a1b2c3d4e5f60708', file: 'src/a.js' }), null)
})

check('候选不合法（null）→ 返回 null，不抛', () => {
  assert.equal(disabledRevivedBy([disabledOcc], null), null)
})

check('没有停用条目（空表）→ null', () => {
  assert.equal(disabledRevivedBy([], { kind: 'rule', rule_id: 'SEC-003' }), null)
})

console.log('\n# 写入层：已停用条目不得被静默改回 active（撤回黏性）')

const root = mkdtempSync(join(tmpdir(), 'coderef-disabled-revival-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, '.coderef', 'dsh'), { recursive: true })

// writeFpStore 要求条目字段齐全（id/kind/status/reason/expires_at；rule 类要 rule_id）
const fullDisabled = {
  id: 'fp-disabled-rule', kind: 'rule', rule_id: 'SEC-003', fingerprint: '',
  file: '', line_hint: 0, snippet: '',
  reason: '这条规则误报率过高，已下线（人工复核结论）',
  source: 'human', created_by: '李醉', created_at: '2026-12-01T00:00:00.000Z',
  expires_at: '2099-01-01T00:00:00.000Z',
  status: 'disabled', disabled_at: '2026-12-20T00:00:00.000Z', disabled_by: '李醉', disabled_reason: '这条规则误报率过高，已下线',
}

check('能写入一条 disabled 条目（正常写入不受阻）', () => {
  writeFpStore({ root, entries: [fullDisabled] })
})

check('把 disabled 改回 active → 写盘拒绝（撤回黏性）', () => {
  assert.throws(
    () => writeFpStore({ root, entries: [{ ...fullDisabled, status: 'active' }] }),
    /已被停用.*不得静默改回|撤回/,
  )
})

check('新增同 id 的 active 条目冒充原 disabled 条目 → 写盘拒绝', () => {
  assert.throws(
    () => writeFpStore({ root, entries: [{ ...fullDisabled, status: 'active', reason: '换个理由再登记一次' }] }),
    /不得静默改回/,
  )
})

check('写成别的状态（disabled 保持）不触发拒绝', () => {
  writeFpStore({ root, entries: [{ ...fullDisabled, status: 'disabled' }] })
})

console.log(`\n${passed} checks passed`)
