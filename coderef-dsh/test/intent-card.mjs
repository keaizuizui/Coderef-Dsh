/**
 * 阶段十四 R2（拆卡工具）：自然语言 → 意图卡草案。
 *
 * 零新依赖，三条真 assert。验证工具面没有把草案通道的约束吞掉：
 *   - 卡只写 .proposals/，status 只能是 proposed，生效目录无卡；
 *   - 非法卡在 buildArgs 就被拒绝，无文件落盘；
 *   - 同 id 二次写入被拒绝，原卡内容逐字不变。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import {
  createIntentCardToolDefinition,
  intentCardToolSpec,
  PROPOSALS_DIR,
  EFFECTIVE_DIR,
} from '../src/tools/declarations/intent-card.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-intent-card-'))
let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const spec = intentCardToolSpec({ projectRoot: root })
const tool = createKernelTool(spec)
const definition = createIntentCardToolDefinition({ projectRoot: root })

const proposalsDir = join(root, PROPOSALS_DIR)
const effectiveDir = join(root, EFFECTIVE_DIR)

const src = '用户说：登录页点"记住我"后刷新仍要重新登录。'
const acceptance = '运行 node test/login.mjs，退出码为 0 且输出包含 "remember-me ok"'
const good = (over = {}) => ({
  id: 'CARD-0001',
  intent_id: 'L1-0002',
  source_text: src,
  acceptance,
  ...over,
})

try {
  console.log('\n# 断言 1：未确认不生效')
  await check('草案写入 .proposals/，status=proposed，生效目录无卡；render 不展开原文', async () => {
    const raw = await spec.buildArgs(good(), { projectRoot: root })
    assert.equal(raw.ok, true)

    const file = join(proposalsDir, 'CARD-0001.json')
    assert.equal(existsSync(file), true, '草案必须落在 .proposals/')

    const card = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(card.status, 'proposed', '状态只能是 proposed')
    assert.equal(card.source_text, src, '来源原文必须逐字保留')
    assert.equal(card.intent_id, 'L1-0002', '必须带意图引用')
    assert.equal(card.acceptance, acceptance, '必须带可核验的验收方式')
    assert.equal('confirmed' in card, false, '不得写 confirmed')

    // 生效目录里没有这张卡，也没有任何卡（本批只做草案侧）。
    assert.equal(existsSync(join(effectiveDir, 'CARD-0001.json')), false)
    const effectiveJson = existsSync(effectiveDir)
      ? readdirSync(effectiveDir).filter(name => name.endsWith('.json'))
      : []
    assert.deepEqual(effectiveJson, [], '生效目录不得出现卡')

    // 走 tool.call 与 definition.execute 的结果一致，且渲染不展开原文。
    const outcome = await tool.call(good({ id: 'CARD-0002' }))
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /CARD-0002/)
    const text = outcome.content[0].text
    assert.match(text, /\.proposals/, 'render 必须给出卡路径')
    assert.equal(text.includes(src), false, 'render 不应展开大段来源原文')

    const value = await definition.execute(good({ id: 'CARD-0003' }))
    assert.match(value.report, /意图卡草案已写入/)
  })

  console.log('\n# 断言 2：非法卡拒绝')
  await check('非法 id / 缺验收方式 / 缺来源 → buildArgs 抛错，且无文件落盘', async () => {
    const cases = [
      ['非法 id（路径穿越）', good({ id: '../evil' }), /id 非法/],
      ['非法 id（含斜杠）', good({ id: 'a/b' }), /id 非法/],
      ['非法 id（空）', good({ id: '' }), /id.*非空字符串/],
      ['缺验收方式', { id: 'CARD-NOACCEPT', intent_id: 'L1-0002', source_text: src }, /验收方式/],
      ['验收方式是形容词', good({ id: 'CARD-ADJ', acceptance: '好' }), /验收方式必须是可核验的判据/],
      ['缺来源', { id: 'CARD-NOSRC', intent_id: 'L1-0002', acceptance }, /来源原文/],
    ]
    for (const [label, args, pattern] of cases) {
      assert.throws(() => spec.buildArgs(args, { projectRoot: root }), pattern, label)
    }

    // 这些非法卡一个都没落盘。
    for (const badId of ['evil', 'b', 'CARD-NOACCEPT', 'CARD-ADJ', 'CARD-NOSRC']) {
      assert.equal(existsSync(join(proposalsDir, `${badId}.json`)), false, `${badId} 不应落盘`)
    }

    // 走 definition.execute 同样拒绝（工厂把参数映射失败抛给调用方）。
    await assert.rejects(
      () => definition.execute({ id: 'CARD-NOACCEPT2', intent_id: 'L1-0002', source_text: src }),
      /参数映射失败/,
    )
    assert.equal(existsSync(join(proposalsDir, 'CARD-NOACCEPT2.json')), false)
  })

  console.log('\n# 断言 3：草案不覆盖已有卡')
  await check('同 id 二次写入 → 拒绝，原卡内容逐字不变', async () => {
    const first = good({ id: 'CARD-DUP' })
    const raw1 = await spec.buildArgs(first, { projectRoot: root })
    assert.equal(raw1.ok, true)

    const file = join(proposalsDir, 'CARD-DUP.json')
    const before = readFileSync(file, 'utf8')

    const second = good({
      id: 'CARD-DUP',
      source_text: '第二次的原文（不该覆盖）',
      acceptance: '另一套验收判据 second-run-xyz',
    })
    const raw2 = await spec.buildArgs(second, { projectRoot: root })
    assert.equal(raw2.ok, false)
    assert.equal(raw2.conflict, true)
    assert.match(raw2.reason, /CARD-DUP.*不覆盖/)

    assert.equal(readFileSync(file, 'utf8'), before, '原卡内容必须逐字不变')
    assert.equal(JSON.parse(before).source_text, src)

    // 走 definition.execute 同样拒绝，卡仍不被改写。
    await assert.rejects(() => definition.execute(second), /不覆盖/)
    assert.equal(readFileSync(file, 'utf8'), before)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
