/**
 * Narrow human credentials and host-authenticated gov signing.
 * Local-only: no kernel or network.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { currentActionFromExec, humanIdentityForAction, resolveEffectiveRoles } from '../src/roles/index.js'
import { createConfirmationGate, createPersistentConfirmation } from '../src/skill/confirmation.js'
import { buildGovConfirmTool } from '../src/tools/declarations/gov-confirm-tool.js'
import { govTransitionToolSpec } from '../src/tools/declarations/gov-transition.js'
import { createKernelTool } from '../src/tools/factory.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const log = { info() {}, warn() {}, debug() {}, error() {} }
const HUMAN = 'human-operator'
const SESSION = 's-narrow-human'
const ROLES = { [SESSION]: 'main_ai', [HUMAN]: 'human' }
const started = Date.parse('2026-12-12T10:00:00.000Z')
let now = started
const ctx = {
  logger: log,
  effect() {},
  userQuestions: {
    async askTimed(payload) {
      const question = payload?.questions?.[0]
      return {
        answers: [{ id: question?.id, selected: ['确认继续'] }],
        answeredBy: HUMAN,
      }
    },
  },
}

console.log('\n# narrow confirmation credentials')

const gate = createConfirmationGate({ ctx, log, roles: ROLES, now: () => now })
const asked = await gate.request({
  sessionId: SESSION,
  stage: 'gov-issue',
  issueId: 'G-001',
  action: 'confirm',
  contentHash: 'sha256:issue-v1',
  agent: { session: { id: SESSION } },
  timeoutMs: 1000,
})

await check('credential keeps issue/action/hash/time/expiry and old answeredBySources remains available', () => {
  assert.equal(asked.confirmed, true)
  assert.equal(asked.issueId, 'G-001')
  assert.equal(asked.action, 'confirm')
  assert.equal(asked.contentHash, 'sha256:issue-v1')
  assert.equal(asked.at, new Date(started).toISOString())
  assert.ok(Date.parse(asked.expiresAt) > started)

  const credentials = gate.confirmationCredentials()
  assert.equal(credentials[SESSION].length, 1)
  assert.equal(credentials[SESSION][0].issueId, 'G-001')
  assert.deepEqual(gate.answeredBySources(), { [SESSION]: [HUMAN] })
})

await check('legacy session-wide sources and credentials without currentAction never promote human', () => {
  const legacy = resolveEffectiveRoles({
    roles: ROLES,
    answeredBy: { [SESSION]: [HUMAN] },
    now,
  })
  assert.equal(legacy[SESSION], 'main_ai')

  const noAction = resolveEffectiveRoles({
    roles: ROLES,
    answeredBy: gate.confirmationCredentials(),
    now,
  })
  assert.equal(noAction[SESSION], 'main_ai')
})

await check('only the matching issue/action/content credential promotes this session', () => {
  const credentials = gate.confirmationCredentials()
  const matching = { issueId: 'G-001', action: 'confirm', contentHash: 'sha256:issue-v1' }
  const allowed = resolveEffectiveRoles({
    roles: ROLES, answeredBy: credentials, currentAction: matching, now,
  })
  assert.equal(allowed[SESSION], 'human')

  for (const currentAction of [
    { ...matching, issueId: 'G-002' },
    { ...matching, action: 'reject' },
    { ...matching, contentHash: 'sha256:issue-v2' },
    { stage: 'define-target' },
  ]) {
    const denied = resolveEffectiveRoles({
      roles: ROLES, answeredBy: credentials, currentAction, now,
    })
    assert.equal(denied[SESSION], 'main_ai', JSON.stringify(currentAction))
  }
})

await check('persistent confirmation mirror retains narrow credential fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-credential-mirror-'))
  try {
    const memoryGate = createConfirmationGate({ ctx, log, roles: ROLES, now: () => now })
    const persistent = createPersistentConfirmation({ confirmation: memoryGate, dir, log })
    const record = await persistent.request({
      sessionId: SESSION,
      stage: 'gov-issue',
      issueId: 'G-010',
      action: 'confirm',
      contentHash: 'sha256:issue-v10',
      agent: { session: { id: SESSION } },
      timeoutMs: 1000,
    })
    assert.equal(record.confirmed, true)
    const file = readdirSync(dir).find(name => name.endsWith('.jsonl'))
    const lines = readFileSync(join(dir, file), 'utf8').trim().split('\n').map(JSON.parse)
    const mirrored = lines.at(-1)
    assert.equal(mirrored.issue_id, 'G-010')
    assert.equal(mirrored.action, 'confirm')
    assert.equal(mirrored.content_hash, 'sha256:issue-v10')
    assert.equal(mirrored.expires_at, record.expiresAt)

    const restoredGate = createConfirmationGate({ ctx, log, roles: ROLES, now: () => now })
    const restoredCount = restoredGate.restore([mirrored])
    assert.equal(restoredCount, 1)
    const restored = restoredGate.confirmationCredentials()[SESSION][0]
    assert.equal(restored.issueId, 'G-010')
    assert.equal(restored.action, 'confirm')
    assert.equal(restored.contentHash, 'sha256:issue-v10')
    assert.equal(restored.expiresAt, record.expiresAt)

    const expired = { ...mirrored, issue_id: 'G-011', expires_at: new Date(now - 1).toISOString() }
    assert.equal(restoredGate.restore([expired]), 0)
    assert.equal(restoredGate.confirmationCredentials()[SESSION].length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('trusted host identity promotes only the active session for the current action', () => {
  const matching = { issueId: 'G-001', action: 'confirm' }
  const allowed = resolveEffectiveRoles({
    roles: ROLES,
    currentAction: matching,
    sessionId: SESSION,
    authenticatedIdentity: HUMAN,
  })
  assert.equal(allowed[SESSION], 'human')

  assert.equal(resolveEffectiveRoles({
    roles: ROLES, sessionId: SESSION, authenticatedIdentity: HUMAN,
  })[SESSION], 'main_ai')
  assert.equal(resolveEffectiveRoles({
    roles: ROLES, currentAction: matching, sessionId: SESSION,
    authenticatedIdentity: 'MODEL-FORGED',
  })[SESSION], 'main_ai')
  assert.equal(resolveEffectiveRoles({
    roles: ROLES, currentAction: matching, authenticatedIdentity: HUMAN,
  })[SESSION], 'main_ai')
})

await check('multiple issues in one stage keep separate narrow credentials', async () => {
  const multi = createConfirmationGate({ ctx, log, roles: ROLES, now: () => now })
  for (const issueId of ['G-101', 'G-102']) {
    const record = await multi.request({
      sessionId: SESSION, stage: 'gov-issue', issueId, action: 'confirm',
      contentHash: `sha256:${issueId}`, agent: { session: { id: SESSION } }, timeoutMs: 1000,
    })
    assert.equal(record.confirmed, true)
  }
  const credentials = multi.confirmationCredentials()
  assert.equal(credentials[SESSION].length, 2)
  for (const issueId of ['G-101', 'G-102']) {
    const allowed = resolveEffectiveRoles({
      roles: ROLES, answeredBy: credentials,
      currentAction: { issueId, action: 'confirm', contentHash: `sha256:${issueId}` }, now,
    })
    assert.equal(allowed[SESSION], 'human', issueId)
  }
})

await check('currentActionFromExec derives only governed transition/confirm actions', () => {
  const confirmExec = {
    name: 'coderef_gov_confirm',
    arguments: { mode: 'sign', issue_id: 'G-001', content_hash: 'MODEL-FORGED' },
  }
  assert.deepEqual(currentActionFromExec(confirmExec), { issueId: 'G-001', action: 'confirm' })
  assert.deepEqual(currentActionFromExec(confirmExec, { contentHash: 'sha256:host-v1' }), {
    issueId: 'G-001', action: 'confirm', contentHash: 'sha256:host-v1',
  })
  assert.deepEqual(currentActionFromExec({
    name: 'coderef_gov_transition',
    arguments: { action: 'reject', issue_id: 'G-001' },
  }), { issueId: 'G-001', action: 'reject' })
  assert.equal(currentActionFromExec({
    name: 'coderef_gov_transition', arguments: { action: 'meta', issue_id: 'G-001' },
  }), undefined)
  assert.equal(currentActionFromExec({ name: 'write', arguments: { issue_id: 'G-001' } }), undefined)
})

await check('expired credential does not promote human', () => {
  const credentials = gate.confirmationCredentials()
  const expiresAt = Date.parse(credentials[SESSION][0].expiresAt)
  now = expiresAt
  const expired = resolveEffectiveRoles({
    roles: ROLES,
    answeredBy: credentials,
    currentAction: { issueId: 'G-001', action: 'confirm', contentHash: 'sha256:issue-v1' },
    now,
  })
  assert.equal(expired[SESSION], 'main_ai')
  now = started
})

console.log('\n# gov signer identity comes from host, never model arguments')

const issues = [
  { id: 'G-001', title: 'issue', status: 'Detected' },
]
function fakeBackend() {
  const calls = []
  return {
    calls,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'coderef_gov_issues') {
        return {
          ok: true,
          issues,
          status_counts: { Detected: 1, Confirmed: 0, Fixing: 0, Verified: 0, Archived: 0, Rejected: 0 },
        }
      }
      return { ok: true, issue: { id: args.issue_id, status: 'Confirmed' } }
    },
  }
}

await check('model-supplied confirmedBy without authenticated host identity cannot sign', async () => {
  const backend = fakeBackend()
  const tool = buildGovConfirmTool({ backend, projectRoot: '/p' })
  const result = await tool.execute({
    mode: 'sign', issue_id: 'G-001', confirmedBy: 'AI 自报张三',
  }, {
    agent: { session: { id: SESSION }, role: 'human' },
  })
  assert.match(result.report, /宿主确认|认证身份| host/i)
  assert.equal(backend.calls.filter(call => call.name === 'coderef_gov_transition').length, 0)
})

await check('host identity resolver supplies actor and model confirmedBy cannot override it', async () => {
  const backend = fakeBackend()
  const tool = buildGovConfirmTool({
    backend,
    projectRoot: '/p',
    getHumanIdentity: exec => exec?.host?.auth?.actor,
  })
  const result = await tool.execute({
    mode: 'sign', issue_id: 'G-001', confirmedBy: 'MODEL-FORGED',
  }, {
    agent: { session: { id: SESSION } },
    host: { auth: { actor: 'host-张三' } },
  })
  const moved = backend.calls.find(call => call.name === 'coderef_gov_transition')
  assert.ok(moved, result.report)
  assert.equal(moved.args.actor, 'host-张三')
  assert.notEqual(moved.args.actor, 'MODEL-FORGED')
  assert.match(result.report, /host-张三/)
})

await check('gov_transition actor is host-derived, never copied from model arguments', async () => {
  const backend = fakeBackend()
  const spec = govTransitionToolSpec({
    backend,
    projectRoot: '/p',
    getHumanIdentity: exec => exec?.host?.auth?.actor,
  })
  const tool = createKernelTool(spec)
  const exec = { host: { auth: { actor: 'host-张三' } } }
  const outcome = await tool.call({
    issue_id: 'G-001', action: 'reject', reason: '误报', actor: 'MODEL-FORGED',
  }, exec)
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  const moved = backend.calls.find(call => call.name === 'coderef_gov_transition')
  assert.equal(moved.args.actor, 'host-张三')

  const anonymousBackend = fakeBackend()
  const anonymous = createKernelTool(govTransitionToolSpec({
    backend: anonymousBackend, projectRoot: '/p',
  }))
  await anonymous.call({
    issue_id: 'G-001', action: 'reject', reason: '误报', actor: 'MODEL-FORGED',
  }, {})
  const anonymousCall = anonymousBackend.calls[0]
  assert.equal(Object.prototype.hasOwnProperty.call(anonymousCall.args, 'actor'), false)
})

await check('matching narrow credential also supplies actor for the signing tool', () => {
  const exec = {
    name: 'coderef_gov_confirm',
    arguments: { mode: 'sign', issue_id: 'G-001' },
    agent: { session: { id: SESSION } },
  }
  const identity = humanIdentityForAction({
    roles: ROLES,
    answeredBy: gate.confirmationCredentials(),
    currentAction: currentActionFromExec(exec),
    sessionId: SESSION,
    now,
  })
  assert.equal(identity, HUMAN)
  assert.equal(humanIdentityForAction({
    roles: ROLES,
    answeredBy: gate.confirmationCredentials(),
    currentAction: { issueId: 'G-OTHER', action: 'confirm' },
    sessionId: SESSION,
    now,
  }), '')
})

await check('declaration keeps confirmedBy schema for compatibility but no longer requires it', () => {
  const tool = buildGovConfirmTool({ backend: fakeBackend(), projectRoot: '/p' })
  assert.equal(tool.parameters.properties.confirmedBy.type, 'string')
  assert.equal(tool.parameters.required.includes('confirmedBy'), false)
})

console.log(`\n${passed} checks passed`)
