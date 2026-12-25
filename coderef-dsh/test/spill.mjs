/**
 * spill 信封解包（tools/declarations/spill.js）——封住「有路径 ≠ 有结论」这条边界。
 *
 * 钉住的事：
 *   1. 判据是封闭白名单：只有「非空 file_path + 全部键都是信封元信息」才算信封；
 *      真实返回体自带 file_path 业务字段时不得被判成信封（否则会去读错文件）；
 *   2. unpackSpill 三态：inline（不是信封，原样带回）/ spill（读回载荷）/
 *      unreadable（是信封但读不回，调用方必须 fail-closed，路径写进理由）；
 *   3. spillUnreadableReason 说清「这是读取失败，不是没有结果」。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isSpillEnvelope,
  spillPathOf,
  spillUnreadableReason,
  unpackSpill,
} from '../src/tools/declarations/spill.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const dir = mkdtempSync(join(tmpdir(), 'coderef-spill-'))
const payloadFile = join(dir, 'payload.json')
writeFileSync(payloadFile, JSON.stringify({ ok: true, items: [1, 2, 3] }))
const badJsonFile = join(dir, 'bad.json')
writeFileSync(badJsonFile, '{not-json')
const arrayFile = join(dir, 'array.json')
writeFileSync(arrayFile, JSON.stringify([1, 2, 3]))
const missingFile = join(dir, 'missing.json')

try {
  console.log('\n# spill 信封判定：真实返回体自带 file_path 不得误判')

  check('1. 只有「非空 file_path + 信封元信息键」才认作信封', () => {
    const envelope = { note: '结果较大已落盘', file_path: payloadFile, chars: 31 }
    assert.equal(isSpillEnvelope(envelope), true)
    assert.equal(isSpillEnvelope({ file_path: payloadFile }), true)
    assert.equal(spillPathOf(envelope), payloadFile)
  })

  check('2. 返回体自带 file_path 业务字段 + 其它载荷字段 → 不是信封，原样按 inline 返回', () => {
    const realResult = { ok: true, file_path: payloadFile, items: ['a'], total: 3 }
    assert.equal(isSpillEnvelope(realResult), false)
    assert.equal(spillPathOf(realResult), '')
    assert.deepEqual(unpackSpill(realResult), { kind: 'inline', value: realResult })
  })

  check('3. 空 file_path、缺 file_path、非对象都不是信封', () => {
    assert.equal(isSpillEnvelope({ note: 'x', file_path: '' }), false)
    assert.equal(isSpillEnvelope({ note: 'x', chars: 10 }), false)
    assert.equal(isSpillEnvelope(null), false)
    assert.equal(isSpillEnvelope('file'), false)
    assert.equal(isSpillEnvelope([1, 2]), false)
  })

  check('4. 信封多出未登记的元信息键：封闭白名单判它不是信封（内核新增信封键时须同步 ENVELOPE_KEYS）', () => {
    const extended = { note: 'x', file_path: payloadFile, chars: 31, mtime: 123 }
    assert.equal(isSpillEnvelope(extended), false)
    assert.equal(unpackSpill(extended).kind, 'inline')
  })

  console.log('\n# unpackSpill 三态：inline / spill / unreadable')

  check('5. inline：不是信封的返回值原样带回', () => {
    const inline = { status: 'ok', findings: [] }
    assert.deepEqual(unpackSpill(inline), { kind: 'inline', value: inline })
  })

  check('6. spill：信封读回载荷，后续判定与内联情形一致', () => {
    const out = unpackSpill({ note: '结果较大已落盘', file_path: payloadFile, chars: 31 })
    assert.equal(out.kind, 'spill')
    assert.deepEqual(out.value, { ok: true, items: [1, 2, 3] })
  })

  check('7. unreadable：路径不存在 / JSON 坏 / 载荷不是对象，一律读不回', () => {
    const missing = unpackSpill({ note: 'x', file_path: missingFile, chars: 10 })
    assert.equal(missing.kind, 'unreadable')
    assert.equal(missing.path, missingFile)
    assert.equal(missing.chars, 10)

    const bad = unpackSpill({ file_path: badJsonFile })
    assert.equal(bad.kind, 'unreadable')
    assert.equal(bad.path, badJsonFile)
    assert.equal(bad.chars, null)

    const arr = unpackSpill({ file_path: arrayFile })
    assert.equal(arr.kind, 'unreadable')
    assert.equal(arr.path, arrayFile)
  })

  check('8. spillUnreadableReason 带路径、说清「读取失败，不是没有结果」', () => {
    const reason = spillUnreadableReason({ path: missingFile, chars: 10 })
    assert.ok(reason.includes(missingFile))
    assert.match(reason, /已落盘但读不回/)
    assert.match(reason, /这是读取失败，不是「没有结果」/)
    assert.match(reason, /（10 字符）/)

    const noChars = spillUnreadableReason({ path: missingFile, chars: null })
    assert.ok(noChars.includes(missingFile))
    assert.doesNotMatch(noChars, /字符/)
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed\n`)
