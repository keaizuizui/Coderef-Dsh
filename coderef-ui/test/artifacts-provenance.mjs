/**
 * 成果血统（provenance，6.6.39）前端：规范化 + 渲染（纯函数，无需 DOM）。
 *
 * 钉住：
 *   - normalizeProvenance：stale 只接受 true/false，其它（含缺省）→ 'unknown'，绝不猜成未过期；
 *     files 最多 3 个且必须带 path；generator 与 files 都空 → null；
 *   - normalizeArtifacts 保留 provenance（缺失 → null，不编造）；
 *   - renderArtifacts：有 provenance → 卡片出现 `coderef-artifacts__provenance` 块，
 *     含生成方 / 来源指纹 / 过期口径；无 provenance → 不出现该块；stale=true → data-stale="true"。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeArtifacts,
  normalizeProvenance,
  renderArtifacts,
} from '../src/client/artifacts-tab.js'

/** 测试用 t：key + 值的 JSON，便于断言「哪条文案带了什么参数」。 */
const T = (key, values) => (values ? `${key}(${JSON.stringify(values)})` : key)

const flat = node => JSON.stringify(node, (key, value) => {
  if (key === '_owner' || key === '_store' || key === 'ref' || key === 'props' && value && value.children && typeof value.children === 'function') return undefined
  return typeof value === 'function' ? '[fn]' : value
})

test('normalizeProvenance：stale 三态归一、files 上限 3、空则 null', () => {
  assert.equal(normalizeProvenance(null), null)
  assert.equal(normalizeProvenance({}), null, 'generator 与 files 都空 → null')
  assert.equal(normalizeProvenance({ generator: '  ', files: [] }), null)

  const ok = normalizeProvenance({
    generator: ' report/plain-page ',
    generatedAt: 1700000000000,
    stale: 'unknown',
    note: '未记录来源指纹',
    files: [
      { path: 'a.html', fingerprint: 'sha256:11111111' },
      { path: 'b.md', fingerprint: '' },
      { path: 'c.md', fingerprint: 'sha256:33333333' },
      { path: 'd.md', fingerprint: 'sha256:44444444' },
      { fingerprint: 'no-path' },
    ],
  })
  assert.equal(ok.generator, 'report/plain-page')
  assert.equal(ok.generatedAt, 1700000000000)
  assert.equal(ok.stale, 'unknown')
  assert.equal(ok.note, '未记录来源指纹')
  assert.equal(ok.files.length, 3, '最多 3 个文件')
  assert.deepEqual(ok.files.map(f => f.path), ['a.html', 'b.md', 'c.md'], '没有 path 的项被跳过，且排在第 4 个之前截断')

  assert.equal(normalizeProvenance({ stale: true, generator: 'g' }).stale, 'true')
  assert.equal(normalizeProvenance({ stale: false, generator: 'g' }).stale, 'false')
  assert.equal(normalizeProvenance({ stale: 'true', generator: 'g' }).stale, 'unknown', '字符串 true 不认，按未知')
  assert.equal(normalizeProvenance({ stale: 1, generator: 'g' }).stale, 'unknown')
})

test('normalizeArtifacts 保留 provenance；没有就是 null（不补）', () => {
  const list = normalizeArtifacts([
    { id: 'audit', title: '审计', status: 'ready', coverage: 'full', source: 'deterministic', provenance: { generator: 'kernel', stale: true, files: [{ path: '.coderef/a.json', fingerprint: 'sha256:abcd1234' }] } },
    { id: 'intent', title: '意图', status: 'ready', coverage: 'full', source: 'human' },
  ])
  assert.equal(list[0].provenance.generator, 'kernel')
  assert.equal(list[0].provenance.stale, 'true')
  assert.deepEqual(list[0].provenance.files, [{ path: '.coderef/a.json', fingerprint: 'sha256:abcd1234' }])
  assert.equal(list[1].provenance, null)
})

test('renderArtifacts：有血统画出血统块（生成方/指纹/过期口径）；无血统不画', () => {
  const withProv = normalizeArtifacts([{
    id: 'report-plain', title: '人话报告', status: 'ready', coverage: 'full', source: 'deterministic',
    provenance: {
      generator: 'report/plain-page',
      generatedAt: 1700000000000,
      stale: false,
      files: [{ path: '.coderef/report/plain/index.html', fingerprint: 'sha256:12345678' }],
    },
  }])
  const node = renderArtifacts({
    state: { kind: 'ok', artifacts: withProv, counts: { ready: 1, partial: 0, draft: 0, missing: 0, total: 1 } },
    t: T,
  })
  const text = flat(node)
  assert.match(text, /coderef-artifacts__provenance/)
  assert.match(text, /artifacts\.provGenerator/)
  assert.match(text, /report\/plain-page/)
  assert.match(text, /artifacts\.provFingerprint/)
  assert.match(text, /\.coderef\/report\/plain\/index\.html/)
  assert.match(text, /sha256:12345678/)
  assert.match(text, /artifacts\.provStaleFalse/)

  const noProv = normalizeArtifacts([{ id: 'intent', title: '意图', status: 'ready', coverage: 'full', source: 'human' }])
  const plainNode = renderArtifacts({
    state: { kind: 'ok', artifacts: noProv, counts: { ready: 1, partial: 0, draft: 0, missing: 0, total: 1 } },
    t: T,
  })
  assert.doesNotMatch(flat(plainNode), /coderef-artifacts__provenance/)
})

test('renderArtifacts：stale=true → data-stale="true" 且走「可能已过期」口径；unknown 走未知口径', () => {
  const staleNode = renderArtifacts({
    state: {
      kind: 'ok',
      artifacts: normalizeArtifacts([{
        id: 'report-plain', title: '人话报告', status: 'ready', coverage: 'full', source: 'deterministic',
        provenance: { generator: 'report/plain-page', stale: true, note: '有更新的审计结果', files: [] },
      }]),
      counts: { ready: 1, partial: 0, draft: 0, missing: 0, total: 1 },
    },
    t: T,
  })
  const staleText = flat(staleNode)
  assert.match(staleText, /"data-stale":"true"/)
  assert.match(staleText, /artifacts\.provStaleTrue/)
  assert.match(staleText, /有更新的审计结果/)

  const unknownNode = renderArtifacts({
    state: {
      kind: 'ok',
      artifacts: normalizeArtifacts([{
        id: 'audit', title: '审计发现', status: 'ready', coverage: 'full', source: 'deterministic',
        provenance: { generator: 'kernel', stale: 'unknown', note: '未记录来源指纹', files: [] },
      }]),
      counts: { ready: 1, partial: 0, draft: 0, missing: 0, total: 1 },
    },
    t: T,
  })
  const unknownText = flat(unknownNode)
  assert.match(unknownText, /artifacts\.provStaleUnknown/)
  assert.match(unknownText, /未记录来源指纹/)
  assert.doesNotMatch(unknownText, /artifacts\.provStaleFalse/)
})
