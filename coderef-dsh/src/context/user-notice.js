/**
 * 用户消息记录（user-notice）：把「本会话真实用户说过什么」留在宿主侧内存里，
 * 供授权类工具做一次非密码学的、但宿主可核对的「原话片段」硬门。
 *
 * 为什么要有这一层：AI 登记误报（coderef_whitelist action=add）要求
 * `user_authorization`，但此前只校验「非空且 ≥6 字」——模型可以自己编一段
 * 6 字以上的「授权文本」写进参数，再原样落盘，审计字段看起来齐全却证明不了
 * 用户真的授权过。模型自述永远不能当授权凭证；宿主每轮 pre-step 都能看到
 * payload.messages，真正可信的来源是这里记录的用户原话。
 *
 * 纪律：
 *   1. 只认 role==='user' 且（无 source 或 source.kind==='user'）的真人消息——
 *      与 context/index.js 的 latestUserText 同一套判定口径（实现放在这里，
 *      latestUserText 也由本模块导出，避免两份判定慢慢漂移）。插件自己的注入
 *      （source.kind='coderef-intent'）也是 user 角色，不算用户发言。
 *   2. 只存内存（按 sessionId），不落盘、不跨进程：它是宿主当前进程里的旁证，
 *      不是持久凭证。空/无效会话（含 pre-step 的 'global' 缺省占位）不记录、
 *      不接受，宁可在缺少可信会话时拒绝授权。
 *   3. 本轮 payload 没有任何用户文本时不覆盖旧记录（避免一次无消息的
 *      pre-step 把上一轮用户刚说的授权冲掉）；其余情况合并去重、只保留最近
 *      USER_NOTICE_MAX_MESSAGES 条，会话表最多 USER_NOTICE_MAX_SESSIONS 个。
 *   4. 授权核对：user_authorization 规范化空白后必须 ≥ USER_AUTHORIZATION_MIN_CHARS
 *      字，且是某条已记录用户消息（同样规范化后）的子串。规范化只做首尾去空白 +
 *      连续空白折叠成单个空格（换行/制表符/全角空格都按空白处理），不做改写，
 *      不做模糊匹配：不是用户原话片段就拒绝。
 */
/** 每个会话保留的最近真人用户消息条数上限。 */
export const USER_NOTICE_MAX_MESSAGES = 5
/** 最多保留多少个会话的最近消息（LRU 淘汰最旧会话）。 */
export const USER_NOTICE_MAX_SESSIONS = 64
/** user_authorization 最短字数（与 whitelist 工具口径一致）。 */
export const USER_AUTHORIZATION_MIN_CHARS = 6
/** pre-step 在没有会话 id 时用的占位符：不是可信会话，不记录也不接受。 */
export const GLOBAL_SESSION_SENTINEL = 'global'

/** @type {Map<string, string[]>} sessionId -> 规范化的真人用户消息文本（旧 → 新） */
const notices = new Map()

/**
 * 规范化空白：去首尾空白，连续空白（含换行/制表符/全角空格）折叠为一个空格。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeNoticeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * 规范会话 id：必须是可信的非空字符串，且不是 pre-step 的 'global' 占位。
 * @param {unknown} sessionId
 * @returns {string}
 */
export function normalizeNoticeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return ''
  const trimmed = sessionId.trim()
  if (trimmed.length === 0 || trimmed === GLOBAL_SESSION_SENTINEL) return ''
  return trimmed
}

/**
 * 取最近一条用户发言的纯文本。
 *
 * 只认 role=user 且来源是真人（source.kind === 'user'）的那条：注入消息也是
 * user 角色，`coderef-intent`、`runtime-context`、`skill-catalog`、todo 提醒
 * 里本来就含「审计」「coderef_audit」等词，不排除的话，同一行提示会拿自己
 * 上一轮的注入当用户请求而自我续命。没有 source 的消息（测试里的裸消息、
 * 别的宿主）按用户发言处理，不因字段缺失丢掉真请求。
 *
 * @param {unknown} messages pre-step payload 的消息数组（可能缺省）
 * @returns {string}
 */
export function latestUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const source = message.source
    if (source !== null && typeof source === 'object' && source.kind !== 'user') continue
    const content = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) continue
    const text = content
      .filter(part => part !== null && typeof part === 'object' && part.type === 'text')
      .map(part => String(part.text ?? ''))
      .join('\n')
      .trim()
    if (text.length > 0) return text
  }
  return ''
}

/**
 * 从消息数组里取出所有真人用户消息的规范化文本（保持原顺序，去空）。
 * @param {unknown} messages
 * @returns {string[]}
 */
export function userNoticeTexts(messages) {
  if (!Array.isArray(messages)) return []
  /** @type {string[]} */
  const texts = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const source = message.source
    if (source !== null && typeof source === 'object' && source.kind !== 'user') continue
    const content = message.content
    let text = ''
    if (typeof content === 'string') {
      text = content
    } else if (Array.isArray(content)) {
      text = content
        .filter(part => part !== null && typeof part === 'object' && part.type === 'text')
        .map(part => String(part.text ?? ''))
        .join('\n')
    }
    const normalized = normalizeNoticeText(text)
    if (normalized.length > 0) texts.push(normalized)
  }
  return texts
}

/**
 * 记录本会话最近看到的真人用户消息。由 context pre-step 每轮调用。
 *
 * - 无效会话 / 没有用户文本：不写入、不覆盖旧记录，返回 false；
 * - 有用户文本：与旧记录合并（相同文本去重并移到最新），只保留最近
 *   USER_NOTICE_MAX_MESSAGES 条；会话表超过上限时淘汰最旧会话，返回 true。
 *
 * @param {unknown} sessionId
 * @param {unknown} messages pre-step payload 的消息数组
 * @returns {boolean} 是否写入/更新了记录
 */
export function recordUserNotice(sessionId, messages) {
  const sid = normalizeNoticeSessionId(sessionId)
  if (sid.length === 0) return false
  let texts
  try {
    texts = userNoticeTexts(messages)
  } catch {
    return false
  }
  if (texts.length === 0) return false

  const merged = [...(notices.get(sid) ?? [])]
  for (const text of texts) {
    const index = merged.indexOf(text)
    if (index >= 0) merged.splice(index, 1)
    merged.push(text)
  }
  const trimmed = merged.slice(-USER_NOTICE_MAX_MESSAGES)
  // 重新插入让该会话排到最新（Map 保持插入顺序），超限时从最旧开始淘汰。
  notices.delete(sid)
  notices.set(sid, trimmed)
  while (notices.size > USER_NOTICE_MAX_SESSIONS) {
    const oldest = notices.keys().next().value
    if (oldest === undefined) break
    notices.delete(oldest)
  }
  return true
}

/**
 * 授权硬门：核对 user_authorization 是否为本会话最近记录里某条真人用户消息的
 * 原话片段。宿主侧判定，模型无法通过填参数伪造（它只能引用真实出现过的文本）。
 *
 * @param {unknown} sessionId 调用方会话 id（exec.agent.session.id）
 * @param {unknown} userAuthorization 工具参数 user_authorization
 * @param {{ minChars?: number }} [options]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkUserAuthorization(sessionId, userAuthorization, options = {}) {
  const minChars = Number.isFinite(options.minChars) ? Math.max(1, Math.trunc(options.minChars)) : USER_AUTHORIZATION_MIN_CHARS
  const raw = typeof userAuthorization === 'string' ? userAuthorization : ''
  const authorization = normalizeNoticeText(raw)
  const chars = [...authorization].length

  if (chars === 0) {
    return {
      ok: false,
      reason: '缺少 user_authorization：登记误报必须带用户在本会话最近消息中明确要求/同意登记的原话片段'
        + `（至少 ${minChars} 字）；AI 不能自行编造授权文本，没有用户授权不能登记。`,
    }
  }
  if (chars < minChars) {
    return {
      ok: false,
      reason: `user_authorization 太短（${chars} 字，至少 ${minChars} 字）：`
        + '请原样引用用户在本会话最近消息里明确授权登记这条误报的那一段话（不能自行缩写或编造）。',
    }
  }

  const sid = normalizeNoticeSessionId(sessionId)
  if (sid.length === 0) {
    return {
      ok: false,
      reason: 'user_authorization 无法核验：没有可信的会话 id（必须在真实会话里调用 coderef_whitelist action=add）——'
        + '宿主需要按会话核对用户原话；请在真实会话中让用户明确要求登记后重试。',
    }
  }

  const recorded = notices.get(sid) ?? []
  if (recorded.length === 0) {
    return {
      ok: false,
      reason: 'user_authorization 未通过核对：本会话没有可信的用户消息记录，无法证明用户授权过登记这条误报；'
        + '请让用户在本会话最近消息里明确要求/同意登记后再试（AI 不能自报授权）。',
    }
  }
  if (!recorded.some(text => text.includes(authorization))) {
    return {
      ok: false,
      reason: 'user_authorization 未通过核对：这段文字不是用户在本会话最近消息中的原话片段（模型不能自行编造或改写授权文本）；'
        + '请原样引用用户明确要求/同意登记这条误报的原话再试。',
    }
  }
  return { ok: true }
}

/**
 * 清空记录（不传 sessionId 清全部）。测试与宿主卸载时用。
 * @param {unknown} [sessionId]
 */
export function clearUserNotices(sessionId) {
  if (sessionId === undefined) {
    notices.clear()
    return
  }
  const sid = normalizeNoticeSessionId(sessionId)
  if (sid.length > 0) notices.delete(sid)
}

/** 测试用别名：清空全部会话记录。 */
export function __resetUserNotices() {
  notices.clear()
}

/**
 * 只读快照（测试/诊断用）：返回某会话保存的最近用户消息文本副本。
 * @param {unknown} sessionId
 * @returns {string[]}
 */
export function peekUserNotices(sessionId) {
  const sid = normalizeNoticeSessionId(sessionId)
  if (sid.length === 0) return []
  return [...(notices.get(sid) ?? [])]
}
