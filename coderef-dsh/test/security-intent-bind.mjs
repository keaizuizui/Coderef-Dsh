/**
 * Intent binding session/project validation.
 * Local-only: real binding service, no kernel.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIntentBinding } from '../src/intent/binding.js'
import { buildBindArgs, intentBindToolSpec } from '../src/tools/declarations/intent-bind.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-intent-scope-'))
const intentDir = join(root, 'custom-intents')
mkdirSync(intentDir, { recursive: true })
function intent(id, tier) {
  return {
    id, tier, status: 'confirmed', title: id, statement: 'test fixture',
    compiles_to: { kind: 'forbid_paths', patterns: ['never/**'] },
  }
}
writeFileSync(join(intentDir, 'L0-0001.json'), JSON.stringify(intent('L0-0001', 'L0')))
writeFileSync(join(intentDir, 'L1-0002.json'), JSON.stringify(intent('L1-0002', 'L1')))
writeFileSync(join(intentDir, 'L2-0004.json'), JSON.stringify({
  id: 'L2-0004', tier: 'L2', status: 'open', title: 'L2', statement: 'open question',
  skill_hint: 'hint', open_questions: ['?'],
}))

const binding = createIntentBinding({ dir: root, log: { warn() {} } })
const intentSet = {
  byId: new Map([
    ['L0-0001', intent('L0-0001', 'L0')],
    ['L1-0002', intent('L1-0002', 'L1')],
    ['L2-0004', { id: 'L2-0004', tier: 'L2', status: 'open' }],
  ]),
}
const ctx = { intentBinding: binding, projectRoot: root, intentSet }
const execFor = session => ({ agent: { session: { id: session } } })

try {
  console.log('\n# intent bind cannot cross session or fabricate project scope')

  await check('matching exec session binds; model cannot explicitly target another session', async () => {
    const result = await buildBindArgs({
      session: 's-own', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-own',
    }, ctx, execFor('s-own'))
    assert.equal(result.ok, true)
    assert.equal(result.binding.session, 's-own')

    await assert.rejects(() => buildBindArgs({
      session: 's-victim', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-victim',
    }, ctx, execFor('s-own')), /只能绑定当前会话/)
    assert.equal(await binding.read('s-victim'), null)
  })

  await check('missing exec session fails closed', async () => {
    await assert.rejects(() => buildBindArgs({
      session: 's-no-exec', intent_id: 'L0-0001', tier: 'L0',
    }, ctx, undefined), /当前宿主会话/)
    assert.equal(await binding.read('s-no-exec'), null)
  })

  await check('unknown intent and id/tier mismatch are rejected before write', async () => {
    for (const args of [
      { session: 's-scope', intent_id: 'L0-FORGED', tier: 'L0' },
      { session: 's-scope', intent_id: 'L0-0001', tier: 'L2' },
      { session: 's-scope', intent_id: 'L1-0002', tier: 'L0' },
    ]) {
      await assert.rejects(() => buildBindArgs(args, ctx, execFor('s-scope')), /不属于当前项目|tier.*不匹配/)
    }
    assert.equal(await binding.read('s-scope'), null)
  })

  await check('lazy intentSet getter used by the plugin is accepted', async () => {
    const result = await buildBindArgs({
      session: 's-lazy', intent_id: 'L1-0002', tier: 'L1', work_item_id: 'WI-lazy',
    }, {
      intentBinding: binding, projectRoot: root, intentSet: () => intentSet,
    }, execFor('s-lazy'))
    assert.equal(result.ok, true)

    await assert.rejects(() => buildBindArgs({
      session: 's-lazy-2', intent_id: 'L1-0002', tier: 'L0', work_item_id: 'WI-lazy-2',
    }, {
      intentBinding: binding, projectRoot: root, intentSet: () => intentSet,
    }, execFor('s-lazy-2')), /tier.*不匹配/)
  })

  await check('only confirmed active intents can bind, including trustedHost maintenance', async () => {
    const statuses = [
      ['L0-PROPOSED', 'proposed'],
      ['L2-OPEN', 'open'],
      ['L2-RETIRED', 'retired'],
    ]
    for (const [id, status] of statuses) {
      const tier = id.startsWith('L1') ? 'L1' : id.startsWith('L2') ? 'L2' : 'L0'
      const base = intent(id, tier)
      const record = tier === 'L2' || status === 'open'
        ? {
            id, tier, status, title: id, statement: 'open question',
            skill_hint: 'hint', open_questions: ['?'],
          }
        : { ...base, status }
      intentSet.byId.set(id, record)
      writeFileSync(join(intentDir, `${id}.json`), JSON.stringify(record))
      for (const trustedHost of [false, true]) {
        const session = `s-status-${id}-${trustedHost}`
        const ctxWithMode = { ...ctx, trustedHost }
        const args = {
          session,
          intent_id: id, tier, work_item_id: `WI-${id}-${trustedHost}`,
        }
        const exec = trustedHost ? undefined : execFor(session)
        await assert.rejects(
          () => buildBindArgs(args, ctxWithMode, exec),
          /status|confirmed|active|生效|状态/,
          `${id} status=${status} trustedHost=${trustedHost}`,
        )
        assert.equal(await binding.read(args.session), null)
      }
    }

    // The existing confirmed fixture remains bindable in both modes.
    const ok = await buildBindArgs({
      session: 's-active', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-active',
    }, ctx, execFor('s-active'))
    assert.equal(ok.ok, true)
  })

  await check('loaded project intent directory is validated even without injected Map', async () => {
    const fromDisk = await buildBindArgs({
      session: 's-disk', intent_id: 'L1-0002', tier: 'L1', work_item_id: 'WI-disk',
    }, {
      intentBinding: binding, projectRoot: root, intentDir,
    }, execFor('s-disk'))
    assert.equal(fromDisk.ok, true)

    await assert.rejects(() => buildBindArgs({
      session: 's-disk-2', intent_id: 'L0-0001', tier: 'L2',
    }, {
      intentBinding: binding, projectRoot: root, intentDir,
    }, execFor('s-disk-2')), /tier.*不匹配/)
  })

  await check('tool execute forwards host exec and specification keeps schema compatible', async () => {
    const spec = intentBindToolSpec({ projectRoot: root, intentBinding: binding, intentSet })
    const tool = spec // resolveArgs is exercised through the real factory in intent-bind.mjs too
    assert.equal(tool.name, 'coderef_intent_bind')
    assert.equal(tool.parameters.required.includes('session'), true)
    const { createKernelTool } = await import('../src/tools/factory.js')
    const kernelTool = createKernelTool(spec)
    const outcome = await kernelTool.call({
      session: 's-tool', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-tool',
    }, execFor('s-tool'))
    assert.equal(outcome.isError, false, outcome.content?.[0]?.text)

    const forged = await kernelTool.call({
      session: 's-other', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-forged',
    }, execFor('s-tool'))
    assert.equal(forged.isError, true)
    assert.match(forged.error.message, /只能绑定当前会话/)
    assert.equal(await binding.read('s-other'), null)

    const omittedSession = await kernelTool.call({
      intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-omitted',
    }, execFor('s-tool-omitted'))
    assert.equal(omittedSession.isError, false, omittedSession.content?.[0]?.text)
    assert.ok(await binding.read('s-tool-omitted'))
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
