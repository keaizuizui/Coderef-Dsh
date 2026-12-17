/**
 * 梦：草稿链「生产 → 消费」端到端（本地 OpenAI 兼容 stub）。
 *
 * 上一版只验了两件不相干的事：生产器确实发了 `run` 请求（假内核），
 * 以及内核格式的草稿能被读回（手工写入）。那证明不了「生产器驱动内核 →
 * 内核调 LLM 生成草稿 → 消费端读回同一份内容」这条链。
 *
 * 这里补上真正的链路：
 *   1. 本机起一个 OpenAI 兼容 stub（只监听 127.0.0.1，不联网）；
 *   2. 内核用 `CODEREF_BASE_URL` 指向 stub，`CODEREF_API_KEY` 用非占位符值；
 *   3. 先用 `coderef_dream(action=seed)` 喂一条真 seed（草稿需要可起草上下文）；
 *   4. 生产器 `maybeProduce()` 触发 review_draft → 内核调 stub → 写 drafts/；
 *   5. `coderef_dream(action=drafts)` 读回，断言条目文本就是 stub 返回的那句话。
 *
 * 真 Key 的可选用例默认 SKIP：设 `DREAM_REAL_E2E=1` 且提供真实
 * `CODEREF_API_KEY` 才执行；它只断言「读到的是非空草稿内容 + 证据核验通过」，
 * 不假设模型会返回哪句话。
 *
 * 缺内核时顶格 `skipped:` 并 exit 0（由 run-all 记 SKIP，不伪装 PASS）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createDreamProducer } from '../src/resident/dream-producer.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const kernelHome = process.env.CODEREF_HOME ?? join(repoRoot, 'coderef-ai')
const quiet = { debug() {}, info() {}, warn() {}, error() {} }
/** 非占位符：内核的 is_available() 会拒绝 test / sk-xxx 这类示例值。 */
const STUB_KEY = 'stub-e2e-key-9f3a2b'

function skip(reason) {
  console.log(`\nskipped: ${reason}`)
  console.log('（未执行测试，未报 PASS）')
  process.exit(0)
}

if (!python) skip(`找不到内核解释器（试过：${resolvedPython.tried}）`)
if (!existsSync(join(kernelHome, 'core', 'mcp_server.py'))) {
  skip(`找不到内核源码：${join(kernelHome, 'core', 'mcp_server.py')}`)
}
const gitProbe = spawnSync('git', ['--version'], { encoding: 'utf8' })
if (gitProbe.status !== 0) {
  skip(`git 不可用（草稿需要 git 上下文）：${gitProbe.error?.message ?? gitProbe.stderr ?? '未知原因'}`)
}

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 本机 OpenAI 兼容 stub：记录命中次数，payload 可在用例中替换。 */
function startStub() {
  const state = { payload: { items: [] }, hits: 0, bodies: [] }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      state.hits += 1
      state.bodies.push(body)
      const content = JSON.stringify(state.payload)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'stub-chatcmpl-1',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'stub-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }))
    })
  })
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      // 返回同一个 state 对象（不是展开副本），这样用例里改 payload / 读 hits 都是实时的。
      resolvePromise(Object.assign(state, { server, baseUrl: `http://127.0.0.1:${port}/v1` }))
    })
  })
}

/** 一个带 git 提交的最小项目：草稿需要「可起草上下文」。 */
function makeProject(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(root, 'a.js'), 'export function run() { return 1 }\n', 'utf8')
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  git(['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'add', '.'])
  const commit = git(['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'commit', '-q', '-m', 'init'])
  if (commit.status !== 0) {
    rmSync(root, { recursive: true, force: true })
    throw new Error(`git commit 失败：${commit.stderr || commit.stdout}`)
  }
  return root
}

/**
 * 用给定 backend 跑一遍「seed → 生产草稿 → 读回」。
 * @param {any} backend
 * @param {string} root
 * @param {{ text?: string, stub?: any }} [expect] stub 给了就在 seed 之后设置应答
 */
async function runDraftChain(backend, root, expect = {}) {
  const seeded = await backend.call(
    'coderef_dream',
    { project_path: root, action: 'seed', text: 'E2E 草稿链路测试事件', kind: 'pitfall' },
    { timeoutMs: 30_000 },
  )
  assert.equal(seeded.status, 'ok', `seed 失败：${seeded.error ?? ''}`)
  const seedId = seeded?.seed?.id
  assert.ok(typeof seedId === 'string' && seedId.length > 0, 'seed 应返回 id')
  if (expect.stub) {
    expect.stub.payload = {
      items: [{ text: expect.text, evidence: [`seed:${seedId}`], confidence: 0.7 }],
      open_questions: ['这事要不要跟进？'],
      next_tools: [],
    }
  }

  const producer = createDreamProducer({
    backend,
    projectRoot: () => root,
    log: quiet,
    options: {
      drafts: true,
      evalReplay: false,
      draftIntervalMs: 0,
      maxPerSession: 1,
      maxPerDay: 2,
      statePath: null,
      recordRun: null,
      now: () => Date.now(),
      deadlineMs: 120_000,
    },
  })
  const produced = await producer.maybeProduce('e2e')
  assert.equal(produced, true, `生产失败：${producer.summary()}`)
  assert.equal(producer.status().lastJob, 'review_draft')
  assert.equal(producer.status().lastStatus, 'ok', `内核返回：${producer.status().lastError}`)
  assert.match(producer.summary(), /草稿已生成/)

  const listed = await backend.call(
    'coderef_dream',
    { project_path: root, action: 'drafts', limit: 10 },
    { timeoutMs: 30_000 },
  )
  assert.equal(listed.status, 'ok', `读草稿失败：${listed.error ?? ''}`)
  const first = (listed.drafts || []).find(item => item.job === 'review_draft')
  assert.ok(first, `没有读到 review_draft 草稿：${JSON.stringify(listed.drafts)}`)
  assert.equal(first.requires_confirmation, true)
  assert.deepEqual(first.next_tools, ['coderef_review', 'coderef_verify_findings'])

  const full = await backend.call(
    'coderef_dream',
    { project_path: root, action: 'drafts', draft_id: first.draft_id },
    { timeoutMs: 30_000 },
  )
  assert.equal(full.status, 'ok', `读草稿全文失败：${full.error ?? ''}`)
  const items = full?.draft?.items || []
  assert.equal(items.length, 1, `应读到 1 条草稿条目，实际 ${items.length}`)
  const item = items[0]
  assert.ok(typeof item.text === 'string' && item.text.length > 0, '草稿条目文本不能为空')
  if (typeof expect.text === 'string') {
    assert.equal(item.text, expect.text, '消费端读到的必须是生产端 LLM 返回的那句话')
  }
  assert.ok(Array.isArray(item.evidence) && item.evidence.includes(`seed:${seedId}`),
    `草稿条目应带 seed:${seedId} 证据，实际 ${JSON.stringify(item.evidence)}`)
  assert.ok(Array.isArray(item.checks) && item.checks.some(c => c.ok === true),
    '草稿条目应记录证据核验结果')
  return { seedId, draftId: first.draft_id, item }
}

async function stubMain() {
  console.log('\n# 本地 OpenAI 兼容 stub：生产 → 消费')
  const stub = await startStub()
  const root = makeProject('coderef-dream-draft-e2e-')
  try {
    const backend = createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: kernelHome,
      env: {
        CODEREF_TOOL_PROFILE: 'lite',
        CODEREF_AUTO_SETUP: '0',
        CODEREF_API_KEY: STUB_KEY,
        CODEREF_BASE_URL: stub.baseUrl,
        CODEREF_MODEL: 'stub-model',
        CODEREF_PROVIDER: 'openai',
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      },
      timeoutMs: 120_000,
    })
    try {
      const started = await backend.start()
      assert.equal(started, true, backend.error)
      const version = await backend.call('coderef_version', {})
      console.log(`[STUB KERNEL] version=${version.version} base=${stub.baseUrl}`)

      const unique = 'E2E-UNIQUE-草稿内容-9f3a2b'
      const result = await runDraftChain(backend, root, { text: unique, stub })

      await check('stub 真的被内核调用过（不是绕开 LLM 直接造草稿）', () => {
        assert.ok(stub.hits >= 1, `stub 命中 ${stub.hits} 次`)
        assert.ok(stub.bodies.some(body => body.includes('review_draft')), '请求里应带 job 提示')
      })
      await check('消费端读到的是 stub 返回的那句话，不是空壳/形状', () => {
        assert.equal(result.item.text, unique)
        assert.equal(result.item.status, 'hypothesis')
        assert.equal(result.item.claim_type, 'advice')
      })
      await check('草稿条目带证据核验结果（不是只回一段文本）', () => {
        assert.equal(result.item.checks.some(c => c.ok), true)
      })
    } finally {
      backend.close?.()
    }
  } finally {
    stub.server.close()
    rmSync(root, { recursive: true, force: true })
  }
}

async function realKeyMain() {
  const key = process.env.CODEREF_API_KEY ?? ''
  if (process.env.DREAM_REAL_E2E !== '1' || key.length === 0) {
    console.log('  --  skipped: 真 Key 草稿 e2e 未执行（设 DREAM_REAL_E2E=1 且提供 CODEREF_API_KEY）')
    return
  }
  console.log('\n# 真 Key（可选）：生产 → 消费')
  const root = makeProject('coderef-dream-draft-real-')
  const backend = createBackend({
    command: python,
    args: ['-m', 'core.mcp_server'],
    cwd: kernelHome,
    env: {
      CODEREF_TOOL_PROFILE: 'lite',
      CODEREF_AUTO_SETUP: '0',
      CODEREF_API_KEY: key,
      ...(process.env.CODEREF_BASE_URL ? { CODEREF_BASE_URL: process.env.CODEREF_BASE_URL } : {}),
      ...(process.env.CODEREF_MODEL ? { CODEREF_MODEL: process.env.CODEREF_MODEL } : {}),
      ...(process.env.CODEREF_PROVIDER ? { CODEREF_PROVIDER: process.env.CODEREF_PROVIDER } : {}),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
    timeoutMs: 180_000,
  })
  try {
    const started = await backend.start()
    assert.equal(started, true, backend.error)
    const result = await runDraftChain(backend, root)
    await check('真模型产出的草稿内容非空，且证据核验通过后再落盘', () => {
      assert.ok(result.item.text.trim().length > 0)
      assert.ok(result.item.evidence.length > 0)
      assert.ok(result.item.checks.some(c => c.ok === true))
    })
  } finally {
    backend.close?.()
    rmSync(root, { recursive: true, force: true })
  }
}

await stubMain()
await realKeyMain()

console.log(`\n${passed} checks passed`)
