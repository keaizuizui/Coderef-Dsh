/**
 * `coderef_gov_report` 的 spill 解包测试。
 *
 * 这里只测声明层的 shapeReport：内核 spill 的 `{note, file_path, chars}` 是信封，
 * 载荷必须读回来走白名单，而不是让模型去读整份原始 spill 文件（那会让 envelope /
 * 错误正文 / 整份 HTML 漏进上下文）。
 *
 * 所有输入均为合成输入（非内核返回），只借用返回体形状，不冒充真内核验证。
 * 零依赖：node 内置 + 临时文件。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertGovReport, shapeReport } from '../src/tools/declarations/gov-report.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-gov-report-test-'))
let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

try {
  console.log('\n# gov_report shapeReport: spill 信封必须解包后走白名单')
  await check('读回载荷后只输出白名单字段，内部字段 / 整份 HTML 不进上下文', () => {
    // 合成输入（非内核返回）：伪造 spill 信封 + 落盘载荷，故意带内部字段。
    const spillFile = join(root, 'gov_spill.json')
    const payload = {
      ok: true,
      action: 'board',
      active_cycle: { id: 'cyc_1', name: '体检 C1', status: 'closed' },
      summary: { total: 6, done: 4, remaining: 2, rejected: 0, recurred: 1, completion_rate: 0.67 },
      status_counts: { done: 4, open: 2 },
      trend: [{ name: '体检 C1', done: 4, remaining: 2, recurred: 1, completion_rate: 0.67 }],
      board_html: join(root, 'gov_board.html'),
      board_html_str: '<html>SPILL_BOARD_BODY_SHOULD_NOT_LEAK</html>',
      _issues: [{ id: 'iss_secret', snapshot: 'SPILL_ISSUE_SHOULD_NOT_LEAK' }],
      envelope: { internal: 'SPILL_INTERNAL_SHOULD_NOT_LEAK' },
    }
    writeFileSync(spillFile, JSON.stringify(payload), 'utf8')
    const text = shapeReport({ note: 'spilled', file_path: spillFile, chars: 99999 })
    assert.match(text, /gov_board\.html/)
    assert.match(text, /完成率 67%/)
    assert.match(text, /跨期趋势（1 期）/)
    assert.doesNotMatch(text, /SPILL_BOARD_BODY_SHOULD_NOT_LEAK/)
    assert.doesNotMatch(text, /SPILL_ISSUE_SHOULD_NOT_LEAK/)
    assert.doesNotMatch(text, /SPILL_INTERNAL_SHOULD_NOT_LEAK/)
    assert.doesNotMatch(text, /请用 read 工具读取/)
    assert.doesNotMatch(text, /不要凭记忆复述/)
  })

  await check('载荷读不回时 fail-closed：不可评，且不让模型去读原始 spill 文件', () => {
    // 合成输入（非内核返回）：指向不存在的文件。
    const text = shapeReport({ file_path: join(root, 'never-existed.json'), chars: 12560 })
    assert.match(text, /不可评|读不回/)
    assert.doesNotMatch(text, /请用 read 工具读取/)
    assert.doesNotMatch(text, /请用 read 工具读取该文件/)
  })

  await check('assertGovReport：真载荷读回后走原有白名单判定（合成边界输入，非内核返回）', () => {
    const spillFile = join(root, 'gov_assert_spill.json')
    const payload = {
      ok: true,
      action: 'board',
      active_cycle: { id: 'cyc_1', name: '体检 C1', status: 'closed' },
      status_counts: { done: 4, open: 2 },
      trend: [{ name: '体检 C1', done: 4, remaining: 2, recurred: 1, completion_rate: 0.67 }],
      board_html: join(root, 'gov_board.html'),
      envelope: { internal: 'SHOULD_NOT_LEAK' },
    }
    writeFileSync(spillFile, JSON.stringify(payload), 'utf8')
    const verdict = assertGovReport({ note: 'spilled', file_path: spillFile, chars: 99999 })
    assert.equal(verdict.ok, true)
    // assert 的产物分支回报的是键名（board_html），不是路径值——见 assertGovReport。
    assert.match(verdict.summary, /board_html/)
    // 只凭路径、载荷读不回时必须拒绝
    assert.equal(assertGovReport({ file_path: join(root, 'missing.json'), chars: 10 }).ok, false)
  })

  await check('载荷不是对象时同样 fail-closed', () => {
    // 合成输入（非内核返回）：载荷是数组，不是信封里的对象。
    const spillFile = join(root, 'gov_spill_array.json')
    writeFileSync(spillFile, JSON.stringify([{ ok: true }]), 'utf8')
    const text = shapeReport({ file_path: spillFile, chars: 12 })
    assert.match(text, /不可评|读不回/)
    assert.doesNotMatch(text, /请用 read 工具读取/)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
