/**
 * Backend guard tests: a wrong project_path must never reach the kernel.
 *
 * Measured behaviour that motivates this: six kernel tools accept a nonexistent
 * path and then create `.coderef/` and `cache/kg/` inside it. Refusing here is
 * the difference between "the call failed" and "the user's disk grew folders".
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { rejectBadProjectPath } from '../src/backend/client.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const dir = mkdtempSync(join(tmpdir(), 'coderef-backend-'))
const file = join(dir, 'a.txt')
writeFileSync(file, 'x', 'utf8')

check('a missing path is refused', () => {
  const reason = rejectBadProjectPath({ project_path: join(dir, 'nope') })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /不存在/)
})

check('a path that is a file is refused', () => {
  const reason = rejectBadProjectPath({ project_path: file })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /不是目录/)
})

check('an existing directory passes', () => {
  assert.equal(rejectBadProjectPath({ project_path: dir }), undefined)
})

check('calls without a project_path are not affected', () => {
  // Some tools take no path at all (version, scan_list); a blanket check would
  // break them.
  assert.equal(rejectBadProjectPath({}), undefined)
  assert.equal(rejectBadProjectPath({ action: 'status' }), undefined)
})

check('an empty or non-string path is left to the kernel', () => {
  // Empty string means "not provided" — the kernel decides, and it reports a
  // clear error for that case.
  assert.equal(rejectBadProjectPath({ project_path: '' }), undefined)
  assert.equal(rejectBadProjectPath({ project_path: 42 }), undefined)
})

check('a nullish argument object is tolerated', () => {
  assert.equal(rejectBadProjectPath(null), undefined)
  assert.equal(rejectBadProjectPath(undefined), undefined)
})

console.log(`\n${passed} checks passed\n`)
