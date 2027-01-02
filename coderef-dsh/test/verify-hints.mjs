/**
 * 「怎么验」提示（verify-hints，6.7.2 / 借鉴 astra-playbook「按任务选检查」）：
 *
 * 钉住：
 *   - 五类检查的规则族映射：PARAM-* → param-field；CHANGE-02..05 → wrong-fix；
 *     CHANGE-06 → dangling-ref；AGENT-SEC-11/25/26/70 → boundary；
 *     AGENT-SEC-06/07/30/33..66/PT/LMEXEC 等注入类 → hostile-input；
 *   - 未归类规则 / 空 / null / 非字符串 → 空串、不出行（宁缺勿编）；
 *   - 措辞是「建议验证、未执行」——不出现「已验证」；
 *   - 报告集成（tech-plain）：命中规则号的问题块多一行 `- **怎么验（建议验证，未执行）**：…`；
 *     未归类规则的问题块不多行；每条问题最多一行；旧调用（无映射）输出不变。
 */
import assert from 'node:assert/strict'

import { VERIFY_CHECK_CLASSES, verifyHintFor, verifyHintInfo } from '../src/report/verify-hints.js'
import { renderTechReport } from '../src/report/tech-plain.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 1. 规则族 → 检查类映射')

await check('PARAM-* → param-field（缺字段 / 空串 / null / false 或 0 四值测试）', () => {
  for (const id of ['PARAM-EXEC-01', 'PARAM-WRITE-01', 'PARAM-PATCH-01']) {
    const info = verifyHintInfo(id)
    assert.equal(info?.check, 'param-field', `${id} 应命中 param-field`)
    assert.match(info.hint, /缺字段/)
    assert.match(info.hint, /false/)
  }
})

await check('CHANGE-02..05 → wrong-fix（原例 + 戳穿错误修法的用例、修前失败修后通过）', () => {
  for (const id of ['CHANGE-02', 'CHANGE-03', 'CHANGE-04', 'CHANGE-05']) {
    const info = verifyHintInfo(id)
    assert.equal(info?.check, 'wrong-fix', `${id} 应命中 wrong-fix`)
    assert.match(info.hint, /错误修法/)
    assert.match(info.hint, /修改前会失败/)
  }
})

await check('CHANGE-06 → dangling-ref（搜全部引用处逐个跑）', () => {
  const info = verifyHintInfo('CHANGE-06')
  assert.equal(info?.check, 'dangling-ref')
  assert.match(info.hint, /引用处/)
})

await check('AGENT-SEC-11/25/26/70 → boundary（阈值本身与两侧值各跑一遍）', () => {
  for (const id of ['AGENT-SEC-11', 'AGENT-SEC-25', 'AGENT-SEC-26', 'AGENT-SEC-70']) {
    const info = verifyHintInfo(id)
    assert.equal(info?.check, 'boundary', `${id} 应命中 boundary`)
    assert.match(info.hint, /两侧值/)
  }
})

await check('注入 / 执行 / 路径穿越 / 反序列化类 → hostile-input；SSRF（64）不误归（6.7.3）', () => {
  for (const id of ['AGENT-SEC-PT', 'AGENT-SEC-36', 'AGENT-SEC-37', 'AGENT-SEC-60', 'AGENT-SEC-LMEXEC', 'AGENT-SEC-07', 'AGENT-SEC-62', 'AGENT-SEC-31']) {
    const info = verifyHintInfo(id)
    assert.equal(info?.check, 'hostile-input', `${id} 应命中 hostile-input`)
    assert.match(info.hint, /特殊字符/)
    assert.match(info.hint, /不是命令/)
  }
  assert.equal(verifyHintInfo('AGENT-SEC-64'), null, 'SSRF 的验证不是「特殊字符输入」，宁缺勿编')
})

await check('五个检查类都至少有一个规则号命中（无空类）', () => {
  const seen = new Set([
    verifyHintInfo('PARAM-EXEC-01')?.check,
    verifyHintInfo('CHANGE-02')?.check,
    verifyHintInfo('CHANGE-06')?.check,
    verifyHintInfo('AGENT-SEC-25')?.check,
    verifyHintInfo('AGENT-SEC-PT')?.check,
  ])
  assert.deepEqual([...seen].sort(), [...VERIFY_CHECK_CLASSES].sort())
})

console.log('\n# 2. 未归类 / 非法输入 → 不出行（宁缺勿编）')

await check('未归类规则 / 缺规则号 / 非字符串 → verifyHintFor 空串、verifyHintInfo null', () => {
  for (const id of ['AGENT-SEC-01', 'MAT-CFG-04', 'CHANGE-01', 'L0-0001', 'PARAM', 'RANDOM-99']) {
    assert.equal(verifyHintFor(id), '', `${id} 不应出提示`)
    assert.equal(verifyHintInfo(id), null)
  }
  for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
    assert.equal(verifyHintFor(bad), '')
    assert.equal(verifyHintInfo(bad), null)
  }
})

await check('措辞是「建议验证、未执行」：所有提示都不含「已验证」，且足够具体', () => {
  const ids = ['PARAM-EXEC-01', 'CHANGE-02', 'CHANGE-06', 'AGENT-SEC-25', 'AGENT-SEC-PT']
  for (const id of ids) {
    const hint = verifyHintFor(id)
    assert.ok(hint.length >= 20, `${id} 提示太短：${hint}`)
    assert.equal(hint.includes('已验证'), false, `${id} 不得写成已验证`)
    assert.equal(hint.includes('已修复'), false)
  }
})

console.log('\n# 3. 报告集成（tech-plain 渲染）')

await check('命中规则号的问题块多一行「怎么验（建议验证，未执行）」；未归类不出行；每条最多一行', () => {
  const mapped = renderTechReport([
    { rule: 'AGENT-SEC-36', severity: 'high', title: '命令注入', file_path: 'src/a.js', line: 3, snippet: 'run(cmd)' },
  ], { scannedFiles: 2 })
  assert.match(mapped, /- \*\*怎么验（建议验证，未执行）\*\*：/)
  assert.match(mapped, /特殊字符/)
  const linesOfMapped = mapped.split('\n').filter(l => l.includes('**怎么验')).length
  assert.equal(linesOfMapped, 1, '一条问题最多一行怎么验')

  const unmapped = renderTechReport([
    { rule: 'AGENT-SEC-01', severity: 'high', title: '提示注入风险', file_path: 'src/a.js', line: 3, snippet: 'x' },
  ], { scannedFiles: 2 })
  assert.equal(unmapped.includes('**怎么验'), false, '未归类规则不出这一行')

  const two = renderTechReport([
    { rule: 'PARAM-EXEC-01', severity: 'high', title: '空的 shell 命令', file_path: 'src/a.js', line: 1 },
    { rule: 'MAT-CFG-04', severity: 'high', title: '.gitignore 缺失', file_path: '.gitignore', line: 1 },
    { rule: 'CHANGE-02', severity: 'high', title: '整文件重写丢守卫', file_path: 'src/b.js', line: 2 },
  ], { scannedFiles: 3 })
  assert.equal(two.split('\n').filter(l => l.includes('**怎么验')).length, 2, '两条命中 → 两行（未归类的不出）')
})

await check('纯文本 / 旧调用（无 claimEvidence 字段）仍不崩、原有行不受影响', () => {
  const md = renderTechReport([
    { rule: 'CHANGE-02', severity: 'high', title: '整文件重写丢守卫', file_path: 'src/b.js', line: 2, snippet: 'if (!ok) return' },
  ], { scannedFiles: 1 })
  assert.match(md, /- \*\*定位\*\*：/)
  assert.match(md, /- \*\*建议动作\*\*：/)
  assert.match(md, /- \*\*怎么验（建议验证，未执行）\*\*：/)
  assert.equal(md.includes('证据 sha256'), false, '没有 claimEvidence 时不出证据行（旧输出不受影响）')
})

console.log(`\n${passed} checks passed`)
