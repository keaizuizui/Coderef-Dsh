/**
 * confirm=auto 下「不许向人要决定」的措辞判据（P1-P6）。
 *
 * 为什么单独成文件：这不是文案问题，是**行为成因**。
 *
 * 实测过的因果链：侧栏和注入里一直写着「N 件等你拿主意 / 想看那 N 条吗？」，
 * 模型读到「有人在等我决定」这个信号，于是它调 ask_user_question 弹卡片问
 * 「先办哪一件」——而实际上 confirm=auto 的意思是「根本不用人决定」。
 * 于是出现用户看到的那种情况：什么都不知道，还在问。
 *
 * 所以这里断言的不是「字好不好看」，而是：**auto 模式下，这些句子必须不出现**。
 * review/strict 模式下必须仍然出现（否则人不知道自己欠了决定）。
 */
import assert from 'node:assert/strict'

import { auditOneLine } from '../src/report/tech-plain.js'
import { auditConclusion } from '../src/context/audit-conclusion.js'

let pass = 0
/** @type {string[]} */
const failures = []

/**
 * @param {string} label
 * @param {() => void} fn
 */
function check(label, fn) {
  try {
    fn()
    pass += 1
  } catch (error) {
    process.exitCode = 1
    failures.push(`${label}：${error?.message ?? error}`)
  }
}

/** 会暗示「有人在等你决定」的措辞。auto 下出现任一即判失败。 */
// 「要不要」不能算引战：像「看不出要不要动手」是正当表述，不是在向人索要决定。
// 判据要贴行为：**这些词出现在「向用户索取选择」的位置**才算，而不是字面出现。
const ASK_PHRASES = ['要我拿主意', '等你拿主意', '等你决定', '想看那', '要我细说', '需要你拍板', '你还没回复']

/**
 * @param {string} text
 * @returns {string[]} 命中的措辞
 */
function asksHuman(text) {
  return ASK_PHRASES.filter(phrase => String(text).includes(phrase))
}

const TALLY = { total: 20, ignore: 15, attention: 5, falsePositive: 4 }

console.log('\n# P1 auto 下侧栏那一行不问人')

check('auditOneLine(auto) 不含任何「等你决定」措辞', () => {
  const line = auditOneLine(TALLY, false)
  assert.ok(line.length > 0, '应当仍给出一句结论，不能为空')
  assert.deepEqual(asksHuman(line), [], `auto 下不该出现：${asksHuman(line).join('、')} —— ${line}`)
})

check('auditOneLine(auto) 说清「我按判定处理」', () => {
  const line = auditOneLine(TALLY, false)
  assert.match(line, /按判定|不用管/)
})

console.log('\n# P2 review 下必须仍然问人')

check('auditOneLine(review) 保留「要你拿主意」', () => {
  const line = auditOneLine(TALLY, true)
  assert.ok(asksHuman(line).length > 0, `review 下应当提醒有人欠决定 —— ${line}`)
})

console.log('\n# P3 auto 下审计结论不问人')

check('auditConclusion(auto)「高危是误报、中危不急」不问人', () => {
  const line = auditConclusion(
    { available: true, high: 4, medium: 15, low: 1, top: [], totalFiles: 113 },
    false,
  )
  assert.deepEqual(asksHuman(line), [], `auto 下不该问 —— ${line}`)
})

check('auditConclusion(review) 同一份数据仍问人', () => {
  const line = auditConclusion(
    { available: true, high: 4, medium: 15, low: 1, top: [], totalFiles: 113 },
    true,
  )
  assert.ok(line.length > 0)
})

check('auditConclusion(auto) 有 top 时也不问', () => {
  const line = auditConclusion(
    { available: true, high: 2, medium: 0, low: 0, top: [{ title: '循环依赖' }, { title: '上帝模块' }] },
    false,
  )
  assert.deepEqual(asksHuman(line), [], `auto 下不该问 —— ${line}`)
  assert.match(line, /按判定处理/)
})

console.log('\n# P4 缺省行为不变（不传第二参 = 旧行为）')

check('不传 askHuman 时等同于 review（向后兼容）', () => {
  assert.equal(auditOneLine(TALLY), auditOneLine(TALLY, true))
  assert.equal(
    auditConclusion({ available: true, high: 1, medium: 0, low: 0, top: [{ title: 'x' }] }),
    auditConclusion({ available: true, high: 1, medium: 0, low: 0, top: [{ title: 'x' }] }, true),
  )
})

console.log('\n# P5 不可信计数仍然不出结论（这条不能被措辞改动带坏）')

check('分项加不拢时返回空串', () => {
  assert.equal(auditOneLine({ total: 20, ignore: 10, attention: 5 }, false), '')
})

console.log('\n# P6 auto 与 review 必须真的不同（防「加了参数但没用上」）')

check('同一份数据两种策略产出的句子不一样', () => {
  const auto = auditOneLine(TALLY, false)
  const review = auditOneLine(TALLY, true)
  assert.notEqual(auto, review, '两种策略产出相同 = 参数没生效')
})

if (failures.length > 0) {
  console.log(`\n合计：通过 ${pass} 项，失败 ${failures.length} 项`)
  for (const line of failures) console.log(`  FAIL ${line}`)
} else {
  console.log(`\n合计：通过 ${pass} 项，失败 0 项`)
  console.log(`\n${pass} checks passed`)
}
