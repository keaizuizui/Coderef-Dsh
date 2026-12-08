/**
 * Capability probe tests: the verdict must come from real counters, not from
 * "the call returned an object". Every case pins the exact `graph` / `audit`
 * values and the meaning of `reason` / `summary`.
 *
 * Zero dependencies: node:assert + a fake backend.
 */
import assert from 'node:assert/strict'

import { createCapabilityProbe } from '../src/health/capability.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/**
 * A backend whose single `coderef_query` answer is scripted.
 * Counts calls so cache and single-flight are observable.
 * @param {() => any} answer
 */
function fakeBackend(answer) {
  let calls = 0
  return {
    get calls() {
      return calls
    },
    async call(name, args) {
      calls += 1
      assert.equal(name, 'coderef_query', 'probe must ask coderef_query')
      assert.equal(args.query_type, 'stats', 'probe must ask for stats')
      return answer()
    },
  }
}

const probeFor = answer => createCapabilityProbe({
  backend: fakeBackend(answer),
  projectRoot: 'D:/fixture',
})

console.log('\n# graph classification')

{
  const probe = probeFor(() => ({ node_count: 22, edge_count: 40, ast_files: '22' }))
  const cap = await probe.probe()
  check('edge_count > 0 → graph=full, audit=symbolic, no degradation', () => {
    assert.equal(cap.kernel, 'ready')
    assert.equal(cap.graph, 'full')
    assert.equal(cap.audit, 'symbolic')
    assert.equal(cap.reason, '')
    assert.equal(probe.summary(), '')
  })
}

{
  const probe = probeFor(() => ({ node_count: 22, edge_count: 0, ast_files: '22' }))
  const cap = await probe.probe()
  check('node_count > 0 && edge_count === 0 → graph=files-only with a real reason', () => {
    assert.equal(cap.graph, 'files-only')
    assert.equal(cap.audit, 'symbolic')
    assert.match(cap.reason, /零条边/)
    assert.match(cap.reason, /影响面/)
    assert.match(probe.summary(), /^\[能力\]/)
    assert.match(probe.summary(), /零条边/)
  })
}

{
  const probe = probeFor(() => ({ node_count: 0, edge_count: 0, ast_files: '0' }))
  const cap = await probe.probe()
  check('node_count === 0 → graph=empty', () => {
    assert.equal(cap.graph, 'empty')
    assert.equal(cap.audit, 'file-level')
    assert.match(cap.reason, /图谱为空/)
    assert.match(probe.summary(), /图谱为空/)
  })
}

console.log('\n# audit classification (ast_files is a string)')

{
  const probe = probeFor(() => ({ node_count: 5, edge_count: 9, ast_files: '0' }))
  const cap = await probe.probe()
  check('ast_files "0" → audit=file-level, symbol-level unavailable', () => {
    assert.equal(cap.graph, 'full')
    assert.equal(cap.audit, 'file-level')
    assert.match(cap.reason, /符号级结论不可得/)
    assert.match(probe.summary(), /审计仅文件级/)
  })
}

{
  const probe = probeFor(() => ({ node_count: 5, edge_count: 9, ast_files: '22' }))
  const cap = await probe.probe()
  check('ast_files "22" → audit=symbolic, no degradation', () => {
    assert.equal(cap.audit, 'symbolic')
    assert.equal(cap.reason, '')
    assert.equal(probe.summary(), '')
  })
}

console.log('\n# kernel failure is data, not an exception')

{
  const probe = createCapabilityProbe({
    backend: {
      async call() {
        throw new Error('kernel unavailable: spawn failed')
      },
    },
    projectRoot: 'D:/fixture',
  })

  let threw = false
  let cap
  try {
    cap = await probe.probe()
  } catch {
    threw = true
    process.exitCode = 1
  }

  check('a throwing kernel yields kernel=unavailable and never rejects', () => {
    assert.equal(threw, false, 'probe() must not propagate the backend error')
    assert.equal(cap.kernel, 'unavailable')
    assert.equal(cap.graph, 'unknown')
    assert.equal(cap.audit, 'unknown')
    assert.match(cap.reason, /内核不可达/)
    assert.match(probe.summary(), /不可用/)
    assert.match(probe.summary(), /内核/)
  })
}

{
  const probe = probeFor(() => 'not json')
  const cap = await probe.probe()
  check('an unparseable stats payload is unknown, not a fake healthy verdict', () => {
    assert.equal(cap.kernel, 'ready')
    assert.equal(cap.graph, 'unknown')
    assert.equal(cap.audit, 'unknown')
    assert.match(cap.reason, /无法识别/)
    assert.match(probe.summary(), /无法识别/)
  })
}

console.log('\n# caching and single-flight')

{
  const backend = fakeBackend(() => ({ node_count: 22, edge_count: 0, ast_files: '22' }))
  const probe = createCapabilityProbe({ backend, projectRoot: 'D:/fixture', ttlMs: 60_000 })
  const first = await probe.probe()
  const second = await probe.probe()
  check('two probe() calls inside ttl hit the backend exactly once', () => {
    assert.equal(backend.calls, 1)
    assert.deepEqual(second, first)
  })
}

{
  const backend = fakeBackend(() => ({ node_count: 22, edge_count: 1, ast_files: '22' }))
  const probe = createCapabilityProbe({ backend, projectRoot: 'D:/fixture', ttlMs: 0 })
  await probe.probe()
  await probe.probe()
  check('ttl=0 means every probe re-measures (cache is not permanent)', () => {
    assert.equal(backend.calls, 2)
  })
}

{
  let calls = 0
  const probe = createCapabilityProbe({
    backend: {
      call: () => {
        calls += 1
        return new Promise(resolve => {
          setImmediate(() => resolve({ node_count: 22, edge_count: 0, ast_files: '22' }))
        })
      },
    },
    projectRoot: 'D:/fixture',
  })
  const settled = await Promise.all([probe.probe(), probe.probe(), probe.probe()])
  check('three concurrent probe() calls coalesce into one backend request', () => {
    assert.equal(calls, 1)
    assert.equal(settled[0], settled[1], 'all callers share one capability object')
    assert.equal(settled[1], settled[2])
    assert.equal(settled[0].graph, 'files-only')
  })
}

console.log(`\n${passed} checks passed\n`)
