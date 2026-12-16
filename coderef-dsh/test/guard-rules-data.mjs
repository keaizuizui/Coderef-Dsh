/**
 * 判据即数据（weakreferee 的规则包思路，重写实现）。
 *
 * 钉住四类契约：
 *   1. 形状：真源 JSON 里每条判据都过 validateRule，schema.json 的条件枚举与
 *      CONDITION_TYPES 一致（两处各写一份就会分叉）。
 *   2. 语义：字段没给 ≠ 值不对；引号里的内容不算命令；判不了就跳过、不算通过。
 *   3. 装载期拒装坏正则（编译失败 / 超长 / 疑似灾难性回溯），一条坏判据不影响整包。
 *   4. 两个入口结论一致：纯函数 evaluateRules 与守卫 createParamRuleGuard 判同一条。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONDITION_TYPES,
  RULE_DIR,
  callFingerprint,
  createCallHistory,
  createParamRuleGuard,
  evaluateCondition,
  evaluateRules,
  loadRulePack,
  stripQuoted,
  validatePattern,
  validateRule,
  validateRulePack,
} from '../src/guards/evaluate.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const pack = loadRulePack()

console.log('\n# 判据包：形状与真源')

check('真源判据包全部通过校验，没有被拒装的判据', () => {
  assert.equal(pack.error, undefined)
  assert.deepEqual(pack.rejected, [])
  assert.ok(pack.rules.length >= 4, `实际只装载 ${pack.rules.length} 条`)
})

check('每条判据都登记了出处（testedOn），不是「我觉得应该这么写」', () => {
  for (const rule of pack.rules) {
    assert.ok(Array.isArray(rule.testedOn) && rule.testedOn.length > 0, `${rule.id} 缺 testedOn`)
    for (const ref of rule.testedOn) assert.match(ref, /^test\/[\w.-]+\.mjs$/)
  }
})

check('schema.json 的条件枚举与 CONDITION_TYPES 一致（两处不许各说各话）', () => {
  const schema = JSON.parse(readFileSync(join(RULE_DIR, 'schema.json'), 'utf8'))
  const enumValues = schema.$defs.condition.oneOf
    .flatMap(branch => branch.properties?.type?.enum ?? [])
  assert.deepEqual([...enumValues].sort(), [...CONDITION_TYPES].sort())
})

check('每条判据用到的条件类型都在声明的集合里', () => {
  const walk = node => {
    if (node === null || typeof node !== 'object') return []
    if (node.any !== undefined) return node.any.flatMap(walk)
    if (node.all !== undefined) return node.all.flatMap(walk)
    if (node.not !== undefined) return walk(node.not)
    return [node.type]
  }
  for (const rule of pack.rules) {
    for (const type of walk(rule.condition)) {
      assert.ok(CONDITION_TYPES.includes(type), `${rule.id} 用了未声明的条件类型 ${type}`)
    }
  }
})

console.log('\n# 装载期拒绝：坏判据不拖垮整包')

const baseRule = {
  id: 'TEST-01',
  title: '测试判据',
  when: 'tool:pre',
  appliesTo: { tool: ['bash'] },
  condition: { type: 'emptyString', in: ['arguments.command'] },
  action: 'warn',
  severity: 'C',
  scope: 'contract',
  message: '测试用判据',
  fix: '补上',
}

check('未知条件类型被拒', () => {
  const checked = validateRule({ ...baseRule, condition: { type: 'noSuchType', in: ['arguments.x'] } })
  assert.equal(checked.ok, false)
  assert.match(checked.reason, /未知条件类型/)
})

check('正则编译失败被拒', () => {
  const checked = validateRule({ ...baseRule, condition: { type: 'regexHit', in: ['arguments.command'], pattern: '([' } })
  assert.equal(checked.ok, false)
  assert.match(checked.reason, /编译失败/)
})

check('超长正则与疑似灾难性回溯被拒', () => {
  assert.match(validatePattern('a'.repeat(400)).reason, /超过/)
  assert.match(validatePattern('(a+)+$').reason, /灾难性回溯/)
  assert.match(validatePattern('(.*)*x').reason, /灾难性回溯/)
})

check('重复 id 与坏 action 被拒，好判据仍然装载', () => {
  const checked = validateRulePack({
    version: 1,
    rules: [baseRule, { ...baseRule }, { ...baseRule, id: 'TEST-02', action: 'allow' }],
  })
  assert.equal(checked.rules.length, 1)
  assert.equal(checked.rejected.length, 2)
  assert.match(checked.rejected.map(item => item.reason).join(' '), /重复|block \/ warn/)
})

check('坏 JSON 文件不抛错：返回空规则集 + 原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-rules-'))
  writeFileSync(join(dir, 'param-rules.json'), '{not json', 'utf8')
  const loaded = loadRulePack(dir)
  assert.deepEqual(loaded.rules, [])
  assert.match(loaded.error, /读取失败/)
})

console.log('\n# 三条语义约定')

check('字段没给 ≠ 值不对：regexMiss 在字段缺失时返回 false', () => {
  const condition = { type: 'regexMiss', in: ['arguments.command'], pattern: '^git\\s' }
  const missing = evaluateCondition(condition, { tool: 'bash', args: {}, fingerprint: 'f', session: 's' })
  assert.equal(missing.matched, false)
  const present = evaluateCondition(condition, {
    tool: 'bash', args: { command: 'ls -la' }, fingerprint: 'f', session: 's',
  })
  assert.equal(present.matched, true, '字段在、且不代表 git → regexMiss 命中')
})

check('引号里的内容不算命令：stripQuoted 抹掉字面量', () => {
  assert.equal(stripQuoted('echo "rm -rf /"'), 'echo ""')
  assert.equal(stripQuoted("git commit -m 'add rm logic'"), "git commit -m ''")
  const condition = {
    type: 'regexHit', in: ['arguments.command'], pattern: '\\brm\\b', stripQuoted: true,
  }
  const quoted = evaluateCondition(condition, {
    tool: 'bash', args: { command: 'echo "rm -rf /"' }, fingerprint: 'f', session: 's',
  })
  assert.equal(quoted.matched, false, '引号里的 rm 不算执行 rm')
  const real = evaluateCondition(condition, {
    tool: 'bash', args: { command: 'rm -rf build' }, fingerprint: 'f', session: 's',
  })
  assert.equal(real.matched, true)
})

check('判不了就跳过：没有历史时 argRepeat / failRepeat / callCountSince 都是 skipped', () => {
  for (const type of ['argRepeat', 'failRepeat', 'callCountSince']) {
    const result = evaluateCondition(
      { type, min: 1, windowMs: 60_000 },
      { tool: 'bash', args: {}, fingerprint: 'f', session: 's' },
    )
    assert.equal(result.matched, false, `${type} 不得当作命中`)
    assert.equal(result.skipped, true, `${type} 必须标 skipped（不算通过）`)
  }
})

check('失败后原样重发：只有拿到结果事件才判定', () => {
  const history = createCallHistory()
  const fingerprint = callFingerprint('bash', { command: 'npm test' })
  history.record({ session: 's', fingerprint, failed: null })
  const unknown = evaluateCondition(
    { type: 'failRepeat', min: 1 },
    { tool: 'bash', args: { command: 'npm test' }, fingerprint, session: 's', history },
  )
  assert.equal(unknown.skipped, true, '结果未知时如实跳过')

  history.markResult({ session: 's', fingerprint, failed: true })
  const known = evaluateCondition(
    { type: 'failRepeat', min: 1 },
    { tool: 'bash', args: { command: 'npm test' }, fingerprint, session: 's', history },
  )
  assert.equal(known.matched, true)
})

check('同参数重复：达到 min 才命中，且只数本会话', () => {
  const history = createCallHistory()
  const fingerprint = callFingerprint('bash', { command: 'ls' })
  for (let i = 0; i < 3; i += 1) history.record({ session: 's', fingerprint })
  history.record({ session: 'other', fingerprint })
  const hit = evaluateCondition(
    { type: 'argRepeat', min: 3, windowMs: 600_000 },
    { tool: 'bash', args: { command: 'ls' }, fingerprint, session: 's', history },
  )
  assert.equal(hit.matched, true)
  const otherSession = evaluateCondition(
    { type: 'argRepeat', min: 3, windowMs: 600_000 },
    { tool: 'bash', args: { command: 'ls' }, fingerprint, session: 'other', history },
  )
  assert.equal(otherSession.matched, false, '别的会话的重复不算')
})

check('路径越界：没有项目根时跳过，不猜', () => {
  const condition = { type: 'pathOutside', in: ['arguments.file_path'] }
  const noRoot = evaluateCondition(condition, {
    tool: 'write', args: { file_path: '../x' }, fingerprint: 'f', session: 's',
  })
  assert.equal(noRoot.skipped, true)
  const rooted = evaluateCondition(condition, {
    tool: 'write', args: { file_path: '../x' }, fingerprint: 'f', session: 's', root: '/proj',
  })
  assert.equal(rooted.matched, true)
})

console.log('\n# 守卫与纯函数：同一份数据两种入口结论一致')

check('空命令被判据 PARAM-EXEC-01 拦下，文案带规则 id 与出处', () => {
  const guard = createParamRuleGuard({ pack })
  const reason = guard({ name: 'bash', arguments: { command: '   ' }, agent: { session: { id: 's1' } } })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /PARAM-EXEC-01/)
  assert.match(reason, /src\/guards\/rules/)
})

check('写文件缺路径被判据 PARAM-WRITE-01 拦下', () => {
  const guard = createParamRuleGuard({ pack })
  const reason = guard({ name: 'write', arguments: { content: 'x' } })
  assert.match(String(reason), /PARAM-WRITE-01/)
})

check('正常调用不被拦（不误报）', () => {
  const guard = createParamRuleGuard({ pack })
  assert.equal(guard({ name: 'write', arguments: { file_path: 'a.js', content: 'x' } }), undefined)
  assert.equal(guard({ name: 'bash', arguments: { command: 'ls' } }), undefined)
  assert.equal(guard({ name: 'read', arguments: { file_path: 'a.js' } }), undefined)
})

check('warn 判据只记账、不拦（拒绝权只属于 block）', () => {
  const events = []
  const history = createCallHistory()
  const ledger = { record: event => events.push(event) }
  const guard = createParamRuleGuard({ pack, ledger, history })
  for (let i = 0; i < 3; i += 1) guard({ name: 'read', arguments: { file_path: 'a.js' }, agent: { session: { id: 's2' } } })
  const verdict = guard({ name: 'read', arguments: { file_path: 'a.js' }, agent: { session: { id: 's2' } } })
  assert.equal(verdict, undefined, 'warn 不返回拒绝')
  assert.ok(events.some(event => event.ruleId === 'CROSS-ARG-01' && event.action === 'warn'),
    '重复命中要进账本')
})

check('判不了的事件也进账本（skipped 可观测，不是静默通过）', () => {
  const events = []
  const guard = createParamRuleGuard({ pack, ledger: { record: e => events.push(e) } })
  guard({ name: 'read', arguments: { file_path: 'a.js' } })
  assert.ok(events.some(event => event.ruleId === 'CROSS-RETRY-01' && event.action === 'skip'))
})

check('纯函数与守卫对同一次调用给出同一条规则', () => {
  const call = { tool: 'bash', args: { command: '' } }
  const pure = evaluateRules(pack.rules, call, { session: 's3' })
  const guard = createParamRuleGuard({ pack })
  const reason = String(guard({ name: 'bash', arguments: { command: '' }, agent: { session: { id: 's3' } } }))
  assert.equal(pure.block.ruleId, 'PARAM-EXEC-01')
  assert.match(reason, new RegExp(pure.block.ruleId))
})

console.log(`\n${passed} checks passed`)
