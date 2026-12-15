/**
 * 生产 → 消费：让梦生产器真的落盘，再由 `coderef_dream` 的只读入口真读回来。
 *
 * 为什么不用假载荷：上一版只断言了「内核返回这个形状时渲染层能渲染」，
 * 那证明的是渲染函数，不证明**生产链真的产出了东西**。这里用真内核：
 *
 *   - `eval_replay` 是确定性 job（无 Key 时是纯指标，有 Key 只多一段软摘要），
 *     生产器触发它 → 内核写 `.coderef/dream/evals/<id>.json` → `action=evals` 读回；
 *   - 草稿类 job 需要 LLM 才能生成，本环境没有 Key 时内核会诚实 SKIP，
 *     所以草稿这一侧验的是「内核自己格式的草稿能被 `action=drafts` 读回」
 *     （写入器属于内核；宿主只负责触发，触发路径由 `dream-producer.mjs` 的假内核用例覆盖）。
 *
 * 环境不满足（没有内核解释器/源码）时打印明确 SKIP 并 exit 0，绝不报 PASS。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createDreamProducer } from '../src/resident/dream-producer.js'
import { assertDreamResult, shapeDreamResult } from '../src/tools/declarations/dream.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

function skip(reason) {
  console.log(`\nskipped: ${reason}`)
  console.log('（未执行测试，未报 PASS）')
  process.exit(0)
}

if (!python) skip(`找不到内核解释器（试过：${resolvedPython.tried}）`)
if (!existsSync(join(home, 'core', 'mcp_server.py'))) skip(`找不到内核源码：${join(home, 'core', 'mcp_server.py')}`)

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const backend = createBackend({
  command: python,
  args: ['-m', 'core.mcp_server'],
  cwd: home,
  // lite + 空 Key：让 eval_replay 走确定性指标分支，不联网、不花钱。
  env: {
    CODEREF_TOOL_PROFILE: 'lite',
    CODEREF_AUTO_SETUP: '0',
    CODEREF_API_KEY: '',
    OPENAI_API_KEY: '',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  },
  timeoutMs: 90_000,
})

const root = mkdtempSync(join(tmpdir(), 'coderef-dream-consumer-'))

async function main() {
  const started = await backend.start()
  if (!started) skip(`真内核启动失败：${backend.error || '未知原因'}（不是 PASS）`)
  console.log(`[REAL KERNEL] python=${python}`)
  console.log(`[REAL KERNEL] HOME=${home}`)

  console.log('\n# 生产：生产器触发 eval_replay，内核真的写盘')

  const producer = createDreamProducer({
    backend,
    projectRoot: () => root,
    log: quiet,
    options: {
      drafts: false,
      evalReplay: true,
      evalIntervalMs: 0,
      draftIntervalMs: 0,
      statePath: null,
      recordRun: null,
      // 生产器内部对锁用真实时间；这里也传真实时钟，避免「假时钟 vs 真实 mtime」。
      now: () => Date.now(),
    },
  })

  let produced = false
  await check('生产器跑通一次 eval_replay，且状态是 ok（不是 SKIP / error）', async () => {
    produced = await producer.maybeProduce('test')
    assert.equal(produced, true, `生产失败：${producer.summary()}`)
    assert.equal(producer.status().lastJob, 'eval_replay')
    assert.equal(producer.status().lastStatus, 'ok', `内核返回：${producer.status().lastError}`)
  })

  const evalDir = join(root, '.coderef', 'dream', 'evals')
  await check('内核真的在 .coderef/dream/evals/ 落了文件（不是只回 ok）', () => {
    assert.ok(existsSync(evalDir), `没有目录：${evalDir}`)
    const files = readdirSync(evalDir).filter(name => name.endsWith('.json'))
    assert.ok(files.length >= 1, '目录里没有评估文件')
  })

  console.log('\n# 消费：同一个只读入口把刚落盘的东西读回来')

  await check('coderef_dream(action=evals) 读回刚生产的评估（同 id）', async () => {
    const onDisk = readdirSync(evalDir).filter(name => name.endsWith('.json'))[0]
    const evalId = onDisk.slice(0, -'.json'.length)
    const result = await backend.call(
      'coderef_dream',
      { project_path: root, action: 'evals', limit: 10 },
      { timeoutMs: 60_000 },
    )
    assert.equal(result.status, 'ok', `读取失败：${result.error ?? ''}`)
    assert.ok(Array.isArray(result.evals) && result.evals.length >= 1, '没有读到任何评估')
    assert.ok(
      result.evals.some(item => String(item?.eval_id ?? '') === evalId),
      `落盘的 ${evalId} 没有出现在读取结果里：${result.evals.map(e => e.eval_id).join('、')}`,
    )
    // 声明层（模型真正看到的那一层）也必须认这个返回体。
    assert.equal(assertDreamResult(result).ok, true)
    assert.match(shapeDreamResult(result), /评估回放/)
  })

  console.log('\n# 草稿：内核格式的草稿能被 drafts 入口读到')

  const draftId = 'review_draft-test0001'
  await check('写一份内核格式的草稿 → action=drafts 读到它，并保留「待人工确认」', async () => {
    const draftsDir = join(root, '.coderef', 'dream', 'drafts')
    mkdirSync(draftsDir, { recursive: true })
    writeFileSync(join(draftsDir, `${draftId}.json`), JSON.stringify({
      job: 'review_draft',
      generated_at: '2026-12-15T00:00:00Z',
      requires_confirmation: true,
      next_tools: ['coderef_review', 'coderef_verify_findings'],
      items: [{ title: '检查 X 的异常处理', file: 'src/x.js' }],
      rejected: [],
    }), 'utf8')

    const result = await backend.call(
      'coderef_dream',
      { project_path: root, action: 'drafts', limit: 10 },
      { timeoutMs: 60_000 },
    )
    assert.equal(result.status, 'ok', `读取失败：${result.error ?? ''}`)
    const found = result.drafts.find(item => item.draft_id === draftId)
    assert.ok(found, `没读到 ${draftId}：${result.drafts.map(d => d.draft_id).join('、')}`)
    assert.equal(found.job, 'review_draft')
    assert.equal(found.requires_confirmation, true)
    assert.equal(found.items, 1)
    assert.equal(assertDreamResult(result).ok, true)
    assert.match(shapeDreamResult(result), /待人工确认/)
  })

  await check('空态不是错误：没有评估/草稿的项目如实回空列表', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'coderef-dream-empty-'))
    try {
      const evals = await backend.call(
        'coderef_dream', { project_path: empty, action: 'evals' }, { timeoutMs: 60_000 },
      )
      const drafts = await backend.call(
        'coderef_dream', { project_path: empty, action: 'drafts' }, { timeoutMs: 60_000 },
      )
      assert.equal(evals.status, 'ok')
      assert.equal(drafts.status, 'ok')
      assert.equal(evals.evals.length, 0)
      assert.equal(drafts.drafts.length, 0)
      assert.match(shapeDreamResult(drafts), /还没有草稿/)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
}

try {
  await main()
} finally {
  backend.close?.()
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
