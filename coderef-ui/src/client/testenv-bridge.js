/**
 * 测试环境桥：让项目助理读到宿主侧的配对表。
 *
 * 为什么走 HTTP 而不是 import 组件：`ui-test-env` 是一个包带两半——
 * 浏览器半（五个界面）与 node 半（配对表、mark 路由、cwd 应用）。
 * node 半那部分是测试环境功能的核心，不能摘掉；而它的配对表挂在固定路由
 * `/plugin/test-env/marks` 上。所以「合并进同一套 UI」的正确做法不是复制组件，
 * 是**两个 UI 消费同一份权威数据**：env 管声明，项目助理管展示。
 *
 * 纪律：
 *  - 路由不可达时返回 `{ ok: false }`，界面说「读不到」而不是「没配对」。
 *  - 不缓存过期结论：每次调用都问一次，调用方自己决定刷新频率。
 */

/** node 半注册的路由前缀（与 packages/client/ui-test-env/src/client/index.ts:58 一致）。 */
export const TEST_ENV_ROUTE = '/plugin/test-env'

/**
 * 路由一旦 404 就记住：宿主里没有 ui-test-env 的 node 半时，这条路由是**不存在**，
 * 不是「暂时不可达」。实测中侧栏会反复触发读表，只靠调用方停轮询不够——
 * 每次调用都发请求会刷出上万条 404，把真正的错误埋掉。
 */
let routeMissing = false

/**
 * 同一个 404 只该发一次请求。
 *
 * 侧栏是多会话同时挂载的：三个会话同时进 `fetchMarks()` 时，谁都还没拿到 404，
 * `routeMissing` 就还是 false——实测一次面板打开会并发发出 3 条请求、3 条 404。
 * 所以除了「记住 404」，还要把**进行中的那一次**共享出去。
 */
let inFlight = null

/** 仅供测试：清掉 404 记忆，避免用例之间互相污染。 */
export function __resetTestEnvRoute() {
  routeMissing = false
  inFlight = null
}

/**
 * 读配对表。
 * @param {typeof fetch} [fetchImpl] 可注入，便于测试
 * @returns {Promise<{ok: boolean, marks: Record<string, string>, missing?: boolean}>}
 *   missing 表示路由本身不存在（404），调用方应当停止轮询而不是继续重试。
 */
export async function fetchMarks(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return { ok: false, marks: {} }
  if (routeMissing) return { ok: false, marks: {}, missing: true }
  // 并发进来的调用共享同一次请求，避免「还没记住 404，先各发一条」。
  if (inFlight !== null) return inFlight
  inFlight = readMarks(fetchImpl)
  try {
    return await inFlight
  } finally {
    inFlight = null
  }
}

/**
 * 真正发请求的那一段，只由 fetchMarks 的共享逻辑调用。
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ok: boolean, marks: Record<string, string>, missing?: boolean}>}
 */
async function readMarks(fetchImpl) {
  try {
    const response = await fetchImpl(`${TEST_ENV_ROUTE}/marks`, { credentials: 'same-origin' })
    // 404 = 这条路由在宿主里根本不存在（0.3 默认不带 ui-test-env 的 node 半）。
    // 必须与「暂时读失败」分开：对 404 继续每 60 秒重试只会刷屏 console，
    // 真 GUI 上实测 404 能刷到上万条，把真正的错误埋掉。
    if (response?.status === 404) {
      routeMissing = true
      return { ok: false, marks: {}, missing: true }
    }
    if (!response || typeof response.ok !== 'boolean' || !response.ok) {
      return { ok: false, marks: {} }
    }
    const body = await response.json()
    const raw = body?.marks
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: true, marks: {} }
    }
    /** @type {Record<string, string>} */
    const marks = {}
    for (const [sessionId, directory] of Object.entries(raw)) {
      if (typeof directory === 'string' && directory.length > 0) marks[sessionId] = directory
    }
    return { ok: true, marks }
  } catch {
    return { ok: false, marks: {} }
  }
}

/**
 * 当前会话属于哪一端。
 *
 * @param {Record<string, string>} marks
 * @param {string} sessionId
 * @returns {{kind: 'test'|'dev'|'unknown', directory: string}}
 */
export function envOf(marks, sessionId) {
  if (marks === null || typeof marks !== 'object') return { kind: 'unknown', directory: '' }
  const directory = marks[sessionId]
  if (typeof directory !== 'string' || directory.length === 0) {
    return { kind: 'dev', directory: '' }
  }
  return { kind: 'test', directory }
}

/**
 * 配对表里一共有几个测试端。
 * @param {Record<string, string>} marks
 * @returns {number}
 */
export function pairedCount(marks) {
  if (marks === null || typeof marks !== 'object') return 0
  const set = new Set()
  for (const directory of Object.values(marks)) {
    if (typeof directory === 'string' && directory.length > 0) set.add(directory)
  }
  return set.size
}

/**
 * 环境行：先看 env 插件的配对表，读不到再回退到 Host 注入的自述。
 *
 * 为什么不用 states.environment 当主源：那是插件自己按路径猜的；
 * 配对表是 env 插件 node 半写下的权威事实。两者不一致时以配对表为准，
 * 并在读不到时明说，而不是假装「开发空间」。
 *
 * @param {{ok: boolean, marks: Record<string, string>} | null} testEnv
 * @param {Record<string, any> | null} states
 * @param {string} sessionId
 * @returns {string}
 */
export function buildEnvLine(testEnv, states, sessionId) {
  if (testEnv !== null && testEnv.ok === true) {
    const marks = testEnv.marks ?? {}
    const directory = marks[sessionId]
    if (typeof directory === 'string' && directory.length > 0) {
      return `测试空间 ${directory}`
    }
    const pairs = new Set(Object.values(marks).filter(v => typeof v === 'string' && v.length > 0))
    return pairs.size > 0
      ? `开发空间（已配对 ${pairs.size} 个测试端）`
      : '开发空间（未配对测试端）'
  }
  const fallback = states !== null && typeof states.environment === 'string' ? states.environment : ''
  if (fallback.length > 0) {
    return testEnv !== null ? `${fallback}（配对表读不到）` : fallback
  }
  return ''
}

/**
 * 测试环境相关的补充行：配对表读不到时说明原因，不静默。
 * @param {{ok: boolean} | null} testEnv
 * @returns {string}
 */
export function buildEnvNote(testEnv) {
  if (testEnv === null) return ''
  if (testEnv.ok === true) return ''
  return '测试环境配对表读不到：环境归属只能按路径推断'
}
