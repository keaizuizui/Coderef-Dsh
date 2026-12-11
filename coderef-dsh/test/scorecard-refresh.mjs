/**
 * 记分卡刷新链路测试。
 *
 * 背景：报告页从 .coderef/scorecard.json 读五方面分项，但它曾是一次性产物，
 * 审计更新后 generated_at 反而更旧，页面只能照实写「比本轮检查旧」。
 *
 * 这里钉住三件事：
 *   1. 只有 auditAuto=auto 且记分卡确实比审计旧时才刷，且不重复刷；
 *   2. 失败时插件不写任何文件（落盘由内核原子写负责，失败不留半截）；
 *   3. 真内核 action=scorecard 能生成不早于 scan_ts 的快照，注入落盘失败时
 *      临时文件被清掉、旧快照原封不动。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { auditTaskOutcome, createScorecardRefresher, scorecardNeedsRefresh } from '../src/index.js'

import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const quiet = { debug() {}, warn() {}, info() {} }
const AUDIT_TS = '2026-12-09 11:59:14'

/** 临时项目：一份旧记分卡 + 一个能被内核识别的审计产物。 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'scorecard-refresh-'))
  const dir = join(root, '.coderef')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'audit_findings.json'), JSON.stringify({
    scan_ts: AUDIT_TS,
    total_files: 2,
    findings: [],
  }), 'utf8')
  const stale = {
    generated_at: '2026-12-04T10:04:51+08:00',
    dimensions: [{ id: 'structure', score: 100, status: 'ok' }],
  }
  writeFileSync(join(dir, 'scorecard.json'), JSON.stringify(stale), 'utf8')
  return { root, dir, stalePath: join(dir, 'scorecard.json') }
}

const cardAt = path => JSON.parse(readFileSync(path, 'utf8'))
const tmpFiles = dir => readdirSync(dir).filter(name => name.endsWith('.tmp'))

/**
 * 假内核：模拟 action=scorecard 的原子落盘（先 .tmp 再 rename）。
 * 插件自己不会算分，所以这里必须替内核真的写出一份新快照，
 * 否则「刷新成功」无法与「验到新时间」分开验证。
 */
function fakeBackend(root, { fail = false } = {}) {
  const calls = []
  return {
    calls,
    async call(tool, args, opts) {
      calls.push({ tool, args, opts })
      if (fail) throw new Error('内核模拟故障')
      const card = {
        generated_at: '2026-12-10T12:00:00+08:00',
        dimensions: [{ id: 'structure', score: 90, status: 'ok' }],
      }
      const target = join(root, '.coderef', 'scorecard.json')
      const tmp = `${target}.tmp`
      writeFileSync(tmp, JSON.stringify(card), 'utf8')
      renameSync(tmp, target)
      return JSON.stringify({ ok: true, action: 'scorecard', generated_at: card.generated_at })
    },
  }
}

console.log('\n# 0. 后台审计任务：只有真完成才触发刷新')
check('completed 才算成功；error/unknown 结束但不刷新', () => {
  assert.equal(auditTaskOutcome({ status: 'completed' }), 'completed')
  assert.equal(auditTaskOutcome({ status: 'error' }), 'error')
  assert.equal(auditTaskOutcome({ status: 'unknown' }), 'unknown')
  assert.equal(auditTaskOutcome({ status: 'running' }), 'running')
  assert.equal(auditTaskOutcome(null), 'running')
})

console.log('\n# 1. 新旧判断与渲染层同口径')
check('记分卡比 scan_ts 旧时需要刷新', () => {
  assert.equal(scorecardNeedsRefresh({ generated_at: '2026-12-04T10:04:51+08:00' }, AUDIT_TS), true)
})
check('同秒或更新时不刷新（1 秒容差）', () => {
  assert.equal(scorecardNeedsRefresh({ generated_at: '2026-12-09T11:59:14+08:00' }, AUDIT_TS), false)
  assert.equal(scorecardNeedsRefresh({ generated_at: '2026-12-10T12:00:00+08:00' }, AUDIT_TS), false)
})
check('缺文件/坏 JSON 只补一次，时间缺失不猜', () => {
  assert.equal(scorecardNeedsRefresh(null, AUDIT_TS), true)
  assert.equal(scorecardNeedsRefresh({ generated_at: 'bad' }, AUDIT_TS), false)
  assert.equal(scorecardNeedsRefresh(null, ''), false)
})

console.log('\n# 2. auto 模式：审计更新后刷新一次，之后不重复刷')
const auto = fixture()
const backend = fakeBackend(auto.root)
const refresher = createScorecardRefresher({
  projectRoot: auto.root, // 字符串：index.js 的作用域里就是字符串，不能写 projectRoot()
  backend,
  autoAudit: true,
  scanTs: () => AUDIT_TS,
  log: quiet,
})
const first = await refresher.refresh()
check('刷新成功，且回包带新 generated_at', () => {
  assert.equal(first.status, 'refreshed', first.reason ?? '')
  assert.equal(first.generatedAt, '2026-12-10T12:00:00+08:00')
})
check('内核调用参数正确（只读记分卡 action，强制同步）', () => {
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].tool, 'coderef_interpret')
  assert.equal(backend.calls[0].args.action, 'scorecard')
  assert.equal(backend.calls[0].args.background, false)
  assert.equal(typeof backend.calls[0].args.project_path, 'string')
})
check('落盘时间不早于审计 scan_ts，页面不会再判旧', () => {
  assert.equal(scorecardNeedsRefresh(cardAt(auto.stalePath), AUDIT_TS), false)
})
const second = await refresher.refresh()
check('记分卡已新就不再调内核（不每轮都跑）', () => {
  assert.equal(second.status, 'skipped')
  assert.equal(backend.calls.length, 1)
})

console.log('\n# 3. manual 模式不自动刷新')
const manualRoot = fixture()
const manualBackend = fakeBackend(manualRoot.root)
const manualResult = await createScorecardRefresher({
  projectRoot: manualRoot.root,
  backend: manualBackend,
  autoAudit: false,
  scanTs: () => AUDIT_TS,
  log: quiet,
}).refresh()
check('auditAuto=manual 直接跳过，内核零调用', () => {
  assert.equal(manualResult.status, 'skipped')
  assert.match(manualResult.reason, /manual/)
  assert.equal(manualBackend.calls.length, 0)
  assert.equal(cardAt(manualRoot.stalePath).generated_at, '2026-12-04T10:04:51+08:00')
})

console.log('\n# 4. 失败不留半截文件')
const failed = fixture()
const before = readFileSync(failed.stalePath, 'utf8')
const failBackend = fakeBackend(failed.root, { fail: true })
const failedRefresher = createScorecardRefresher({
  projectRoot: failed.root,
  backend: failBackend,
  autoAudit: true,
  scanTs: () => AUDIT_TS,
  log: quiet,
})
const failedResult = await failedRefresher.refresh()
check('失败如实返回，旧快照原封不动', () => {
  assert.equal(failedResult.status, 'failed')
  assert.match(failedResult.reason, /模拟故障/)
  assert.equal(readFileSync(failed.stalePath, 'utf8'), before)
})
check('插件侧不产生 .tmp 残留', () => {
  assert.deepEqual(tmpFiles(failed.dir), [])
})
const retried = await failedRefresher.refresh()
check('刚失败过就退避，不每轮都去撞坏内核', () => {
  assert.equal(retried.status, 'skipped')
  assert.equal(failBackend.calls.length, 1)
})

console.log('\n# 5. 真内核：action=scorecard 的产出与原子写')
if (python && existsSync(join(home, 'core', 'mcp_server.py'))) {
  const real = fixture()
  const runKernel = code => {
    const r = spawnSync(python, ['-c', code, real.root], {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: home, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeout: 60_000,
    })
    if (r.status !== 0) throw new Error(`内核脚本失败：${r.stderr || r.stdout}`)
    return JSON.parse(r.stdout.trim().split('\n').at(-1))
  }
  const ok = runKernel([
    'import sys, json, os',
    'from core.interpretation_platform import InterpretationPlatform',
    'root = sys.argv[1]',
    'r = InterpretationPlatform().interpret(root, action="scorecard")',
    'd = os.path.join(root, ".coderef")',
    'print(json.dumps({"ok": r.get("ok"), "generated_at": r.get("generated_at"),',
    '  "error": r.get("error"), "tmp": [n for n in os.listdir(d) if n.endswith(".tmp")]},',
    '  ensure_ascii=False))',
  ].join('\n'))
  check('真内核生成成功且无 .tmp 残留', () => {
    assert.equal(ok.ok, true, ok.error ?? '')
    assert.ok(ok.generated_at)
    assert.deepEqual(ok.tmp, [])
  })
  check('generated_at 不早于审计 scan_ts', () => {
    assert.equal(scorecardNeedsRefresh(cardAt(real.stalePath), AUDIT_TS), false)
  })
  const beforeFail = readFileSync(real.stalePath, 'utf8')
  const bad = runKernel([
    'import sys, json, os',
    'from unittest.mock import patch',
    'from core.interpretation_platform import InterpretationPlatform',
    'root = sys.argv[1]',
    'p = os.path.join(root, ".coderef", "scorecard.json")',
    'before = open(p, "rb").read()',
    'with patch("core.scorecard.os.replace", side_effect=OSError("simulated replace failure")):',
    '    r = InterpretationPlatform().interpret(root, action="scorecard")',
    'd = os.path.dirname(p)',
    'print(json.dumps({"ok": r.get("ok"), "error": r.get("error"),',
    '  "tmp": [n for n in os.listdir(d) if n.endswith(".tmp")],',
    '  "unchanged": open(p, "rb").read() == before}, ensure_ascii=False))',
  ].join('\n'))
  check('注入落盘失败：内核报错、清掉临时文件、旧快照不变', () => {
    assert.equal(bad.ok, false)
    assert.match(bad.error, /simulated replace failure/)
    assert.deepEqual(bad.tmp, [])
    assert.equal(bad.unchanged, true)
    assert.equal(readFileSync(real.stalePath, 'utf8'), beforeFail)
  })
  rmSync(real.root, { recursive: true, force: true })
} else {
  console.log('  -- 内核未安装，跳过真内核两项')
}
for (const root of [auto.root, manualRoot.root, failed.root]) rmSync(root, { recursive: true, force: true })

console.log(`\n合计：通过 ${passed} 项`)
console.log(`\n${passed} checks passed`)
