/**
 * 项目助理的内存快照（Client 侧，零新桥）。
 *
 * 数据来源：三张 toolview 卡片渲染时，把最近一次结果写进这里。
 * 侧栏助理订阅它，于是"对话里跑过的工具"变成"侧栏里能常驻看的结果"。
 *
 * 纪律：
 *  - 只存已渲染过的结果，不猜、不补默认值——没跑过就是 null，界面说"还没跑过"。
 *  - 快照对象每次 publish 换新引用（HostObservable 用 Object.is 判变化）。
 *  - 不跨会话累积：卡片在哪个会话渲染，就属于哪个会话；本模块按 sessionId 分桶。
 *
 * 持久化：
 *  - publish 后同步写入 localStorage，key = `coderef-assistant/<sessionId>`，
 *    value = `{ v: 1, metrics, gov, memory, at }`。
 *  - 刷新后首次查某会话时懒加载水合（不扫全 key），避免启动卡顿。
 *  - localStorage 不可用（Node / 隐私模式）、JSON 损坏、写满 quota 一律静默降级为纯内存，不抛错。
 *  - 版本不匹配或结构不对的记录直接丢弃并删除 key，防止旧结构污染侧栏。
 *  - 单条 text 超过 32KB 截断并标记 `truncated: true`（localStorage 有配额）。
 */

const VERSION = 1
const PREFIX = 'coderef-assistant/'
/** 四态开关的全局默认记录：关掉某一态是「人不想看」，不是「这个会话的结论」，所以跨会话沿用。 */
const PREFS_KEY = 'coderef-assistant/state-prefs'
// canvas 只作「结果落地」信号：侧栏画布列表读 snapshot.at 作为 refreshToken，
// 画布卡写一次就能立即重读目录，不必等 30 秒轮询或用户手点刷新。
const KINDS = /** @type {const} */ (['metrics', 'gov', 'memory', 'dream', 'canvas'])
/** 允许被开关的四态 key（与 coderef-dsh/src/context/four-states.js 的 STATE_KEYS 一致）。 */
const STATE_KEYS = /** @type {const} */ (['audit', 'report', 'governance', 'innovation'])
const MAX_TEXT = 32 * 1024

/** @type {Map<string, { metrics: any, gov: any, memory: any, at: number }>} */
const bySession = new Map()
const listeners = new Set()

const empty = () => ({
  metrics: null, gov: null, memory: null, dream: null, canvas: null, observations: [],
  states: null, testEnv: null,
  // 四态开关：跟着会话快照走（这样刷新/水合都还在），并由全局记录播种。
  statePrefs: { hidden: readGlobalHidden() },
  at: 0,
})

/** 稳定的空快照：同一个 session 还没数据时反复读也不触发重渲染。 */
const EMPTY = empty()

/** 拿一个可用的 localStorage；不可用就返回 null（不抛错）。 */
function storage() {
  try {
    const s = globalThis.localStorage
    if (!s) return null
    if (typeof s.getItem !== 'function') return null
    if (typeof s.setItem !== 'function') return null
    if (typeof s.removeItem !== 'function') return null
    return s
  } catch {
    return null
  }
}

function storageKey(sessionId) {
  return PREFIX + sessionId
}

function dropKey(s, sessionId) {
  try { s.removeItem(storageKey(sessionId)) } catch { /* 删不掉也无妨 */ }
}

/**
 * 四态开关的全局默认（跨会话沿用）。
 * 读不到/结构不对就当「一个都没关」——默认全开，宁可多显示也不偷偷藏数据。
 * @returns {string[]} 被关掉的四态 key
 */
function readGlobalHidden() {
  const s = storage()
  if (!s) return []
  let raw
  try { raw = s.getItem(PREFS_KEY) } catch { return [] }
  if (typeof raw !== 'string' || raw.length === 0) return []
  let parsed
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.hidden)) return []
  return parsed.hidden.filter(key => STATE_KEYS.includes(key))
}

/**
 * 把四态开关写进全局默认；失败静默（隐私模式/配额）。
 * @param {string[]} hidden
 */
function writeGlobalHidden(hidden) {
  const s = storage()
  if (!s) return
  try { s.setItem(PREFS_KEY, JSON.stringify({ v: 1, hidden })) } catch { /* 写不进就算了，本会话内还有 */ }
}

/**
 * 规范化一条工具结果：补默认字段 + 超长截断。
 * 幂等，publish 与 persist 都走这里。
 * @param {any} entry
 */
function trimEntry(entry) {
  if (!entry) return null
  const text = typeof entry.text === 'string' ? entry.text : String(entry.text ?? '')
  const truncated = text.length > MAX_TEXT || entry.truncated === true
  const out = {
    text: truncated ? text.slice(0, MAX_TEXT) : text,
    isError: Boolean(entry.isError),
    state: typeof entry.state === 'string' ? entry.state : '',
    at: typeof entry.at === 'number' ? entry.at : 0,
  }
  if (truncated) out.truncated = true
  return out
}

/**
 * 规范化四态开关：只留已知 key，去重，保持稳定顺序。
 * @param {unknown} value
 * @returns {{ hidden: string[] }}
 */
function normalizePrefs(value) {
  const source = value !== null && typeof value === 'object' && Array.isArray(/** @type {any} */ (value).hidden)
    ? /** @type {any} */ (value).hidden
    : []
  return { hidden: STATE_KEYS.filter(key => source.includes(key)) }
}

/**
 * 解析一条持久化记录；结构/版本不对返回 null（调用方负责删 key）。
 * @param {string} raw
 */
function parseSnapshot(raw) {
  let parsed
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.v !== VERSION) return null
  const snap = empty()
  for (const kind of KINDS) {
    const entry = parsed[kind]
    if (entry == null) continue
    if (typeof entry !== 'object' || Array.isArray(entry)) return null
    if (typeof entry.text !== 'string' || typeof entry.state !== 'string') return null
    snap[kind] = trimEntry(entry)
  }
  snap.at = typeof parsed.at === 'number' ? parsed.at : 0
  // states 是后加字段：旧记录没有它就是 null，不因此判整条损坏。
  if (parsed.states !== undefined && parsed.states !== null) {
    if (typeof parsed.states !== 'object' || Array.isArray(parsed.states)) return null
    snap.states = parsed.states
  }
  if (parsed.testEnv !== undefined && parsed.testEnv !== null) {
    if (typeof parsed.testEnv !== 'object' || Array.isArray(parsed.testEnv)) return null
    snap.testEnv = parsed.testEnv
  }
  // statePrefs 同样是后加字段：旧记录没有它就用全局默认，不判整条损坏。
  if (parsed.statePrefs !== undefined && parsed.statePrefs !== null) {
    snap.statePrefs = normalizePrefs(parsed.statePrefs)
  }
  if (!snap.metrics && !snap.gov && !snap.memory && !snap.canvas && snap.at === 0) return null
  return snap
}

/**
 * 懒加载：内存没有该会话时尝试从 localStorage 读回来。
 * 读成功就塞进内存并返回；失败/损坏返回 null（损坏的 key 顺手删掉）。
 * @param {string} sessionId
 */
function hydrate(sessionId) {
  const s = storage()
  if (!s) return null
  let raw
  try { raw = s.getItem(storageKey(sessionId)) } catch { return null }
  if (typeof raw !== 'string' || raw.length === 0) return null
  const snap = parseSnapshot(raw)
  if (!snap) {
    dropKey(s, sessionId)
    return null
  }
  bySession.set(sessionId, snap)
  return snap
}

/**
 * 把快照写进 localStorage；任何失败都静默吞掉（quota / 隐私模式）。
 * @param {string} sessionId
 * @param {{ metrics: any, gov: any, memory: any, at: number }} snapshot
 */
function persist(sessionId, snapshot) {
  const s = storage()
  if (!s) return
  const out = { v: VERSION }
  for (const kind of KINDS) out[kind] = trimEntry(snapshot[kind])
  if (snapshot.states) out.states = snapshot.states
  if (snapshot.testEnv) out.testEnv = snapshot.testEnv
  if (snapshot.statePrefs) out.statePrefs = normalizePrefs(snapshot.statePrefs)
  out.at = typeof snapshot.at === 'number' ? snapshot.at : 0
  try { s.setItem(storageKey(sessionId), JSON.stringify(out)) } catch { /* 写不进就算了，内存还有 */ }
}

/**
 * 取一个会话的快照；没有就返回同一个空对象（引用稳定）。
 * 首次读取时若 localStorage 里有记录会水合回内存。
 * @param {string} sessionId
 */
export function snapshotFor(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return EMPTY
  const cached = bySession.get(sessionId)
  if (cached) return cached
  return hydrate(sessionId) ?? EMPTY
}

/**
 * 订阅任意会话的快照变化。
 * @param {(sessionId: string) => void} listener
 * @returns {() => void} 取消订阅
 */
export function subscribe(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * 记录一次工具结果。只接受已知的三种 kind。
 * @param {string} sessionId
 * @param {'metrics'|'gov'|'memory'} kind
 * @param {{ text: string, isError: boolean, state: string }} payload
 */
export function publish(sessionId, kind, payload) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (!KINDS.includes(kind)) return
  const at = Date.now()
  const previous = bySession.get(sessionId) ?? empty()
  const next = {
    ...previous,
    [kind]: trimEntry({ text: payload.text, isError: payload.isError, state: payload.state, at }),
    at,
  }
  bySession.set(sessionId, next)
  persist(sessionId, next)
  for (const listener of listeners) {
    try { listener(sessionId) } catch { /* 侧栏自己的渲染错误不能影响卡片 */ }
  }
}

/**
 * 写入「四态常驻」状态（来自 pre-step 注入解析）。
 *
 * 与 publish 的区别：publish 记的是某次工具结果，需要模型调工具；
 * 这里记的是 Host 每轮注入的事实，只要对话在进行就会更新——侧栏因此不必等工具。
 *
 * @param {string} sessionId
 * @param {Record<string, unknown>} states 已解析的状态（字段见 observer.parseInjection）
 */
export function publishStates(sessionId, states) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (states === null || typeof states !== 'object' || Array.isArray(states)) return
  const at = Date.now()
  const previous = bySession.get(sessionId) ?? empty()
  // 同一份注入被重复解析（重放、多步注入、面板重挂载）时不得再换一次引用：
  // 换引用就会通知订阅者重渲染，面板因此白转一轮。内容真变了才写。
  if (previous.states !== null && previous.states !== undefined && sameStates(previous.states, states)) return
  const next = { ...previous, states: { ...states, at }, at }
  bySession.set(sessionId, next)
  persist(sessionId, next)
  for (const listener of listeners) {
    try { listener(sessionId) } catch { /* 侧栏渲染错误不影响主对话 */ }
  }
}

/**
 * 两份四态是否等价（浅比较，忽略 store 自己写进去的 `at`）。
 * @param {unknown} left
 * @param {unknown} right
 */
function sameStates(left, right) {
  const strip = value => {
    const out = {}
    if (value === null || typeof value !== 'object') return out
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'at') out[key] = item
    }
    return out
  }
  const a = strip(left)
  const b = strip(right)
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (a[key] !== b[key]) return false
  }
  return true
}

/**
 * 两份配对表是否等价（浅比较：值都是目录字符串）。
 * @param {unknown} left
 * @param {unknown} right
 */
function sameMarks(left, right) {
  const a = left !== null && typeof left === 'object' ? left : {}
  const b = right !== null && typeof right === 'object' ? right : {}
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (a[key] !== b[key]) return false
  }
  return true
}

/**
 * 写入测试环境配对表（来自宿主 `/plugin/test-env/marks`）。
 *
 * 与 states 的分工：states 是 Host 每轮注入的自述，这里是从 env 插件的
 * 权威路由读到的配对事实。两者都存，界面上以 marks 为准、注入作回退。
 *
 * @param {string} sessionId
 * @param {{ok: boolean, marks: Record<string, string>}} payload
 */
export function publishTestEnv(sessionId, payload) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (payload === null || typeof payload !== 'object') return
  const at = Date.now()
  const previous = bySession.get(sessionId) ?? empty()
  const ok = payload.ok === true
  const marks = payload.marks ?? {}
  // 内容没变的重复写入必须变成空操作：不换快照引用、不写盘、不通知。
  // 否则「读表 → 写 store → 通知 → 重渲染 → 再读表」会一直转下去（真 GUI 上 OOM）。
  if (previous.testEnv !== null && previous.testEnv !== undefined
    && previous.testEnv.ok === ok && sameMarks(previous.testEnv.marks, marks)) return
  const next = {
    ...previous,
    testEnv: { ok, marks, at },
    at,
  }
  bySession.set(sessionId, next)
  persist(sessionId, next)
  for (const listener of listeners) {
    try { listener(sessionId) } catch { /* 侧栏渲染错误不影响主对话 */ }
  }
}

/**
 * 打开/关掉某一态（侧栏四态卡片的开关）。
 *
 * 只改「看不看」，不改数据：states 原样留在快照里，关掉再打开立刻能看到当前值。
 * 写两处：本会话快照（刷新后水合回来）+ 全局默认（新会话沿用同一个选择）。
 *
 * @param {string} sessionId
 * @param {string} key 四态 key（audit / report / governance / innovation）
 * @param {boolean} hidden true = 关掉
 */
export function setStateHidden(sessionId, key, hidden) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (!STATE_KEYS.includes(key)) return
  const previous = bySession.get(sessionId) ?? empty()
  const current = normalizePrefs(previous.statePrefs).hidden
  const nextHidden = hidden
    ? STATE_KEYS.filter(item => current.includes(item) || item === key)
    : current.filter(item => item !== key)
  const next = { ...previous, statePrefs: { hidden: nextHidden }, at: Date.now() }
  bySession.set(sessionId, next)
  persist(sessionId, next)
  writeGlobalHidden(nextHidden)
  for (const listener of listeners) {
    try { listener(sessionId) } catch { /* 开关错不了全程；渲染错误由卡片自己兜 */ }
  }
}

/**
 * 清空某个会话的缓存与持久化记录（"清空"按钮 / 测试用）。
 * @param {string} sessionId
 */
export function clearSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const existed = bySession.delete(sessionId)
  const s = storage()
  if (s) dropKey(s, sessionId)
  if (existed) {
    for (const listener of listeners) {
      try { listener(sessionId) } catch { /* 同上 */ }
    }
  }
}

/** 测试/诊断用：只清内存，不清 localStorage（便于验证水合）。 */
export function __reset() {
  bySession.clear()
}

/**
 * 追加一条对话观察（自然积累）。去重：同角色同正文不重复记。
 * 观察不落 localStorage——它是过程，不是结论；刷新后重新观察即可。
 * @param {string} sessionId
 * @param {{ kind: string, label: string, role: string, text: string, at: number }} entry
 * @param {number} limit 上限，超出丢最旧
 */
export function recordObservation(sessionId, entry, limit = 40) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') return
  const previous = bySession.get(sessionId) ?? empty()
  const list = previous.observations ?? []
  const duplicate = list.some(item => item.role === entry.role && item.text === entry.text)
  if (duplicate) return
  const next = {
    ...previous,
    observations: [...list, entry].slice(-limit),
    at: Date.now(),
  }
  bySession.set(sessionId, next)
  for (const listener of listeners) {
    try { listener(sessionId) } catch { /* 侧栏渲染错误不影响观察 */ }
  }
}
