/**
 * 常驻审计「一句话结论」单测：全部是纯函数调用，不读盘、不碰内核。
 *
 * 重点不是文案好看，而是「不撒谎」：
 * 没数据说没跑过，全误报说误报，有真问题才说拍板，过期如实标时间。
 */
import assert from 'node:assert/strict'

import { auditConclusion } from '../src/context/audit-conclusion.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 按字符（而非 UTF-16 码元）数长度，与模块内部同口径。 */
const len = (text) => Array.from(text).length

/** 一份「正常产物」的 status() 形状。 */
function statusOf(overrides = {}) {
  return {
    available: true,
    path: '/proj/.coderef/audit_findings_a.json',
    scanTs: '2026-12-06 09:00:00',
    totalFiles: 103,
    high: 0,
    medium: 0,
    low: 0,
    top: [],
    htmlPath: '/proj/.coderef/report/plain/index.html',
    fresh: true,
    reason: '',
    ...overrides,
  }
}

check('无产物：说还没查过并给出下一步，不说无法判断', () => {
  const line = auditConclusion({ available: false, reason: '未找到审计产物' })
  assert.match(line, /还没检查过/)
  assert.match(line, /要我查/)
  assert.doesNotMatch(line, /无法判断|无问题/)
})

check('尚未刷新（空对象）：按没查过处理', () => {
  const line = auditConclusion({})
  assert.match(line, /还没检查过/)
})

check('产物不可读：说读不出来并给下一步，不冒充没数据', () => {
  const line = auditConclusion({ available: false, reason: '产物不可读，无法判断' })
  assert.match(line, /读不出来/)
  assert.match(line, /重跑/)
})

check('产物不完整：建议重跑，而不是说没问题', () => {
  const line = auditConclusion({ available: false, reason: '产物缺少有效的发现列表，无法判断' })
  assert.match(line, /没查完整/)
  assert.match(line, /重跑/)
})

check('全是误报：说已核实误报、不用管', () => {
  const line = auditConclusion(statusOf({ high: 4, medium: 0, low: 0 }))
  assert.match(line, /4 件查下来都是误报/)
  assert.match(line, /不用管/)
  assert.doesNotMatch(line, /拍板/)
})

check('高危误报 + 中危：分开说误报与可商量', () => {
  const line = auditConclusion(statusOf({ high: 2, medium: 15 }))
  assert.match(line, /2 件查下来是误报/)
  assert.match(line, /另 15 件不急/)
})

check('只有中危：说都不急、问要不要看', () => {
  const line = auditConclusion(statusOf({ high: 0, medium: 7 }))
  assert.match(line, /都不急/)
  assert.match(line, /7 个地方能改进/)
})

check('只有低危：说都是小建议不用管', () => {
  const line = auditConclusion(statusOf({ high: 0, medium: 0, low: 3 }))
  assert.match(line, /3 个都是小建议/)
  assert.match(line, /不用管/)
})

check('零发现：说看了多少文件、没发现要动手的', () => {
  const line = auditConclusion(statusOf({ totalFiles: 103 }))
  assert.match(line, /看了 103 个文件/)
  assert.match(line, /没发现要动手的/)
  assert.doesNotMatch(line, /不用管|误报/)
})

check('两条等你拿主意：只给类别与件数，不给标题和文件名', () => {
  const line = auditConclusion(statusOf({
    high: 2,
    top: [
      { title: '硬编码密码', file: 'src/config.js', severity: 'high' },
      { title: '命令注入', file: 'src/shell.js', severity: 'critical' },
    ],
  }))
  assert.match(line, /2 件高危等你拿主意/)
  assert.doesNotMatch(line, /硬编码密码|命令注入|config\.js|shell\.js/)
  assert.doesNotMatch(line, /误报/)
})

check('三条以上：说至少 3 条，不虚报总数', () => {
  const line = auditConclusion(statusOf({
    high: 9,
    top: [
      { title: '硬编码密码', file: 'a.js', severity: 'high' },
      { title: '命令注入', file: 'b.js', severity: 'high' },
      { title: '裸密钥', file: 'c.js', severity: 'high' },
    ],
  }))
  assert.match(line, /至少 3 件高危/)
  assert.match(line, /等你拿主意/)
  assert.doesNotMatch(line, /9 条/)
})

check('单条：给出类别与件数，不再点名哪一件', () => {
  const line = auditConclusion(statusOf({
    high: 1,
    top: [{ title: '硬编码密码', file: 'src/config.js', severity: 'high' }],
  }))
  assert.match(line, /有 1 件高危等你拿主意/)
  assert.doesNotMatch(line, /硬编码密码|config\.js/)
})

check('blocker 也算高危：三处档位映射同一份（report/severity.js）', () => {
  const line = auditConclusion(statusOf({
    high: 1,
    top: [{ title: '密钥明文落盘', file: 'core/a.py', severity: 'blocker' }],
  }))
  assert.match(line, /有 1 件高危等你拿主意/)
  assert.doesNotMatch(line, /密钥明文落盘|core\/a\.py/)
})

check('标题带规则编号：注入里根本不出现标题，自然也不残留方括号', () => {
  const line = auditConclusion(statusOf({
    high: 1,
    top: [{ title: '[MAT-CI-01] 改完代码后只能靠人工检查', file: 'x.js', severity: 'high' }],
  }))
  assert.doesNotMatch(line, /\[/)
  assert.doesNotMatch(line, /改完代码后只能靠人工检查/)
  assert.match(line, /等你拿主意/)
})

check('数据过期：句尾标出数据时间与已过期', () => {
  const line = auditConclusion(statusOf({ fresh: false, scanTs: '2026-12-03 06:24:28' }))
  assert.match(line, /（数据 12-03 06:24，已过期）$/)
})

check('数据新鲜：不出现过期字样', () => {
  const line = auditConclusion(statusOf({ fresh: true }))
  assert.doesNotMatch(line, /过期|存疑/)
})

check('过期且结论已收缩：句尾过期标记仍完整保留，且不超 60 字', () => {
  const line = auditConclusion(statusOf({
    fresh: false,
    scanTs: '2026-12-03 06:24:28',
    high: 5,
    top: [
      { title: '生产环境的硬编码数据库密码散落在代码里', file: 'a.js', severity: 'high' },
      { title: '改完代码后只能靠人工检查，没有任何自动验证', file: 'b.js', severity: 'high' },
      { title: '别人的代码里能直接读到密钥', file: 'c.js', severity: 'high' },
    ],
  }))
  assert.ok(len(line) <= 60)
  assert.match(line, /（数据 12-03 06:24，已过期）$/)
  assert.doesNotMatch(line, /硬编码数据库密码散落在|改完代码后只能靠人工检查/)
})

check('字段缺失：识别为数据不全，不编数字', () => {
  const line = auditConclusion({ available: true })
  assert.match(line, /数据不全/)
  assert.doesNotMatch(line, /null|NaN|undefined|0 条/)
})

check('畸形输入不抛错，且始终返回非空字符串', () => {
  const inputs = [null, undefined, 'oops', 42, [], [1, 2], { available: 'true' }, { top: 'x' }, true]
  for (const input of inputs) {
    const line = auditConclusion(input)
    assert.equal(typeof line, 'string')
    assert.ok(line.length > 0)
  }
})

check('top 里有脏项（null / 缺标题缺文件）也不崩', () => {
  const line = auditConclusion(statusOf({ high: 2, top: [null, {}, { file: 'src/a.js' }, undefined] }))
  assert.match(line, /等你拿主意/)
  assert.equal(typeof line, 'string')
})

check('所有情形输出都不超过 60 字', () => {
  const samples = [
    { available: false, reason: '产物目录不可读，无法判断' },
    {},
    statusOf({ high: 4, medium: 15, low: 3 }),
    statusOf({ totalFiles: 99999 }),
    statusOf({
      fresh: false,
      scanTs: '2026-12-03 06:24:28',
      high: 9,
      top: [
        { title: '生产环境的硬编码数据库密码散落在代码里', file: 'a.js', severity: 'high' },
        { title: '改完代码后只能靠人工检查，没有任何自动验证', file: 'b.js', severity: 'high' },
        { title: '别人的代码里能直接读到密钥', file: 'c.js', severity: 'high' },
      ],
    }),
  ]
  for (const sample of samples) {
    assert.ok(len(auditConclusion(sample)) <= 60)
  }
})

check('输出不含技术黑话与「无法判断」', () => {
  const samples = [
    { available: false, reason: '产物不可读，无法判断' },
    { available: false, reason: '未找到审计产物' },
    statusOf({ high: 3, medium: 2, low: 1 }),
    statusOf({ high: 1, top: [{ title: '[IRON-SEC-01] 硬编码凭据', file: 'x.js' }] }),
  ]
  for (const sample of samples) {
    const line = auditConclusion(sample)
    assert.doesNotMatch(line, /无法判断|无问题|满分|良好/)
    assert.doesNotMatch(line, /\bAST\b|artifact|envelope|\[[A-Za-z0-9][A-Za-z0-9-]*\]/)
    assert.doesNotMatch(line, /null|NaN|undefined/)
  }
})

console.log(`\n  ${passed} checks passed`)
