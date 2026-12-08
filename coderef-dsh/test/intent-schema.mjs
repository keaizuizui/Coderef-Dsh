/**
 * Lineage (`derived_from`) and compile-status rules for intent assets.
 * Dependency-free: only `node:` builtins.
 */
import assert from 'node:assert/strict'

import { validateDerivedFrom, validateIntent } from '../src/intent/schema.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** A minimal confirmed L1 record; overrides replace top-level fields. */
const confirmedL1 = (over = {}) => ({
  id: 'L1-9001',
  tier: 'L1',
  status: 'confirmed',
  title: 't',
  statement: 's',
  compiles_to: { kind: 'verified_by', check: 'c' },
  ...over,
})

/** A minimal open L2 record — the shape a proposal takes before confirmation. */
const openL2 = (over = {}) => ({
  id: 'L2-9001',
  tier: 'L2',
  status: 'open',
  title: 't',
  statement: 's',
  skill_hint: 'h',
  open_questions: [],
  ...over,
})

console.log('\n# derived_from')

check('missing derived_from normalises to []', () => {
  assert.deepEqual(validateDerivedFrom(undefined, 'X'), [])
  assert.deepEqual(validateDerivedFrom(null, 'X'), [])
})

check('intent without derived_from passes and carries []', () => {
  const record = validateIntent(confirmedL1(), 'intent/L1-9001.json')
  assert.deepEqual(record.derived_from, [])
})

check('a legal list is preserved verbatim', () => {
  const notes = ['dream-a1b2c3d4', 'dream-0001']
  assert.deepEqual(validateDerivedFrom(notes, 'X'), notes)
  const record = validateIntent(confirmedL1({ derived_from: notes }), 'intent/L1-9001.json')
  assert.deepEqual(record.derived_from, notes)
})

check('an empty list is legal', () => {
  assert.deepEqual(validateDerivedFrom([], 'X'), [])
})

check('non-array values are rejected', () => {
  for (const bad of ['dream-a1b2', { 0: 'dream-a1b2' }, 42, true]) {
    assert.throws(() => validateDerivedFrom(bad, 'X'), /must be an array of dream note ids/)
  }
})

check('entries without the dream- prefix are rejected', () => {
  for (const bad of ['note-a1b2', 'a1b2', 'dream-', 'dream-a1_b2', ' dream-a1b2']) {
    assert.throws(() => validateDerivedFrom([bad], 'X'), /must match "dream-<id>"/)
  }
})

check('non-string entries are rejected', () => {
  assert.throws(() => validateDerivedFrom([42], 'X'), /entries must be non-empty strings/)
  assert.throws(() => validateDerivedFrom([null], 'X'), /entries must be non-empty strings/)
})

check('empty-string entries are rejected', () => {
  assert.throws(() => validateDerivedFrom([''], 'X'), /entries must be non-empty strings/)
})

check('duplicate entries are rejected', () => {
  assert.throws(() => validateDerivedFrom(['dream-a1b2', 'dream-a1b2'], 'X'), /is listed twice/)
})

check('duplicates differing only by case are rejected', () => {
  assert.throws(() => validateDerivedFrom(['dream-a1b2', 'DREAM-A1B2'], 'X'), /is listed twice/)
})

check('an invalid list fails the whole record', () => {
  assert.throws(
    () => validateIntent(confirmedL1({ derived_from: 'dream-a1b2' }), 'intent/L1-9001.json'),
    /"derived_from" must be an array/,
  )
})

console.log('\n# compiles_to / status')

check('L2 with compiles_to is still rejected', () => {
  assert.throws(
    () => validateIntent(openL2({ compiles_to: { kind: 'forbid_paths', patterns: ['a'] } }), 'intent/L2-9001.json'),
    /L2 must not declare compiles_to/,
  )
})

check('a non-confirmed L1 with compiles_to is rejected', () => {
  assert.throws(
    () => validateIntent(confirmedL1({ status: 'open' }), 'intent/L1-9001.json'),
    /only allowed on confirmed|proposed intents/,
  )
})

check('a retired L0 with compiles_to is rejected', () => {
  assert.throws(
    () => validateIntent(confirmedL1({ tier: 'L0', status: 'retired' }), 'intent/L0-9001.json'),
    /only allowed on confirmed|proposed intents/,
  )
})

console.log('\n# proposals')

check('a proposal path may carry derived_from', () => {
  const record = validateIntent(
    openL2({ derived_from: ['dream-a1b2c3d4', 'dream-ffff'] }),
    'intent/.proposals/L2-9001.json',
  )
  assert.deepEqual(record.derived_from, ['dream-a1b2c3d4', 'dream-ffff'])
})

check('proposal and asset lineage follow the same rules', () => {
  const bad = openL2({ derived_from: ['dream-a1b2', 'dream-a1b2'] })
  assert.throws(() => validateIntent(bad, 'intent/.proposals/L2-9001.json'), /is listed twice/)
  assert.throws(() => validateIntent(bad, 'intent/L2-9001.json'), /is listed twice/)
})

check('a proposed draft may preview its compilation', () => {
  // A draft must be able to show what it would compile to. If this ever fails,
  // the proposals channel stops being able to preview its own consequences.
  const record = validateIntent({ ...confirmedL1(), status: 'proposed' }, 'intent/.proposals/L0-9001.json')
  assert.equal(record.status, 'proposed')
})

check('an open decision may not be compiled', () => {
  // "Still undecided" is not "drafted but unapproved": the former has no
  // compilation to preview, so allowing one would let an open question guard code.
  assert.throws(
    () => validateIntent({ ...confirmedL1(), status: 'open' }, 'intent/L0-9002.json'),
    /only allowed on confirmed\|proposed intents/,
  )
})

console.log(`\n# ${passed} checks passed`)
