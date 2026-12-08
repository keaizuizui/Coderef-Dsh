/**
 * Admission control tests: the resident layer must be default-deny.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  assertResidentAllowed,
  residentPolicySummary,
  RESIDENT_DIRECT,
  RESIDENT_CONDITIONAL,
  RESIDENT_DENIED,
} from '../src/resident/allowlist.js'
import { scanListToolSpec } from '../src/tools/declarations/scan-list.js'
import { createKernelTool } from '../src/tools/factory.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

check('direct-list tools are admitted', () => {
  for (const name of RESIDENT_DIRECT) assert.equal(assertResidentAllowed(name), true)
})

check('every denied tool is refused with a reason', () => {
  for (const name of RESIDENT_DENIED) {
    assert.throws(() => assertResidentAllowed(name), /禁止名单/)
  }
})

check('a conditional tool without a gate is refused', () => {
  for (const name of RESIDENT_CONDITIONAL) {
    assert.throws(() => assertResidentAllowed(name), /必须提供空值闸门/)
  }
})

check('a conditional tool with a gate is admitted', () => {
  assert.equal(assertResidentAllowed('coderef_arch_audit', { gate: { inspect: () => ({ usable: true }) } }), true)
})

check('an unlisted tool is refused by default', () => {
  assert.throws(() => assertResidentAllowed('coderef_brand_new_tool'), /不在白名单/)
})

check('a missing tool name is refused', () => {
  assert.throws(() => assertResidentAllowed(''), /缺少工具名/)
})

check('the policy carries a countable summary', () => {
  assert.match(residentPolicySummary(), /直接 \d+ \/ 条件 \d+ \/ 禁止 \d+/)
})

check('the audit-derived denials are all present', () => {
  for (const name of ['coderef_gov_workspace', 'coderef_audit_advisor', 'coderef_gov_report', 'coderef_gov_board', 'coderef_asset', 'coderef_whitelist', 'coderef_docs']) {
    assert.ok(RESIDENT_DENIED.includes(name), `${name} missing from the denial list`)
  }
})

check('the resident probe actually calls the gate', () => {
  const src = readFileSync(new URL('../src/resident/scan-probe.js', import.meta.url), 'utf8')
  assert.match(src, /assertResidentAllowed\('coderef_scan'/)
})

// scan_list declaration
const spec = scanListToolSpec({ backend: null, projectRoot: () => '/project' })
const tool = createKernelTool(spec)

check('scan_list maps project_path', () => {
  assert.deepEqual(spec.buildArgs({}), { project_path: '/project' })
})

check('scan_list refuses an empty dimension list', () => {
  const r = spec.assert({ status: 'ok', dimensions: [] })
  assert.equal(r.ok, false)
  assert.match(r.reason, /未返回任何维度/)
})

check('scan_list accepts a real dimension list', () => {
  const r = spec.assert({ status: 'ok', dimensions: [{ name: 'gov' }] })
  assert.equal(r.ok, true)
})

check('scan_list has no write parameters', () => {
  assert.deepEqual(spec.parameters.properties, {})
})

check('scan_list never renders an empty list as "nothing to audit"', async () => {
  const out = await tool.call({}, null)
  assert.equal(out.isError, true)
  assert.doesNotMatch(out.content[0].text, /没有可审计维度/)
})

console.log(`\n${passed} checks passed\n`)
