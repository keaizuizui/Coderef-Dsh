/**
 * 对话观察器（M3）：侧栏"自然积累"的来源。
 *
 * 做法：订阅当前会话的事件流（session.follow），把流里的**人说的话**按规则
 * 压成观察条目，攒进 store。不调模型、不读文件、不依赖工具被调用——
 * 只要在对话，它就在看。
 *
 * 纪律：
 *  - 只提取「谁说了什么」这一层事实，不做推断，不编因果。
 *  - 每条观察带时间与来源（你 / 助理 / 工具），并统一标「还没核实」。
 *  - 有上限、有去重，避免长会话把内存和侧栏撑爆。
 *  - 任何异常都不得影响主对话：整条链路 try/catch，失败只是少攒一条。
 */

/** 观察上限：超过就丢最旧的。 */
const MAX_OBSERVATIONS = 40

/** 同一会话只订阅一次，避免重复渲染时重复开流。 */
const watching = new Set()

/** 值得记的信号词：命中即视为「一句值得留下的话」。 */
const SIGNALS = [
  // 约定要有「长期性」措辞，不能只凭一个「不要」就判定——否则给模型的指令
  // （"不要读文件、不要跑命令"）会被误当成项目约定。
  { kind: 'agreement', label: '约定', pattern: /(记住|以后都|以后不要|统一用|以后一律|约定|规矩)/ },
  { kind: 'decision', label: '决定', pattern: /(决定|就按这个|改成|采用|选定|定下来|不做了|放弃)/ },
  { kind: 'pitfall', label: '坑', pattern: /(报错|失败|超时|崩了|踩坑|根因是|原因在于|坑在)/ },
  { kind: 'finding', label: '发现', pattern: /(我发现|原来|其实是|实际上是|注意到|看起来是)/ },
]

/** 单条观察正文上限，超出截断。 */
const MAX_TEXT = 220

/** pre-step 注入消息的 source.kind：Host 用它标记「这条是系统注入，不是用户说的话」。 */
const INJECTION_SOURCE = 'coderef-intent'

/** 四态行前缀 → 字段名。顺序无关，按行首匹配。 */
const STATE_LINE = [
  ['常驻审计｜', 'audit'],
  ['人话报告｜', 'report'],
  ['屎山治理｜', 'governance'],
  ['创新传播｜', 'innovation'],
  ['探查链：', 'probe'],
  ['资产链：', 'asset'],
  ['专项改造：', 'retrofit'],
  ['意图守卫：', 'intentGuard'],
  ['报告高危：', 'reportTop'],
  ['报告页：', 'reportPage'],
  // 可选的结构化四态明细（单行 JSON，Host 侧尚未注入时这一行就不存在）。
  // 原样存字符串：解析与容错放在展示层，解析失败要能画成一条可见的错误项。
  // 约定形状（只多不少，缺字段就是没有那一层）：
  //   四态明细：{"audit":{"at":"2026-12-06 10:22","scope":"深检 · 覆盖 113 文件"},
  //             "report":{"at":"…","scope":"审计 113 文件","items":["命令注入（collector.js）"],
  //                       "page":"D:\\…\\plain\\index.html"},"governance":{…},"innovation":{…}}
  // at/scope/coverage 进第二层，items/page 进第三层。
  ['四态明细：', 'stateDetail'],
]

/**
 * 解析一条 pre-step 注入消息，抽出四态与各链状态。
 *
 * 为什么在这里解析：Host 的 resident 走 backend.call，不经过工具通道，
 * 所以它的结论永远不会以 tool/result 形式出现；但每轮注入是一条真实的
 * user 消息（source.kind='coderef-intent'），侧栏订阅事件流就能拿到——
 * 不需要另建 Host→Client 桥。
 *
 * @param {string} text
 * @returns {{audit?:string, report?:string, governance?:string, innovation?:string, probe?:string, asset?:string, retrofit?:string, intentGuard?:string, resident?:string} | null}
 */
export function parseInjection(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  /** @type {Record<string, string>} */
  const out = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (line.startsWith('[常驻]')) {
      out.resident = line.slice('[常驻]'.length).trim()
      continue
    }
    for (const [prefix, key] of STATE_LINE) {
      if (line.startsWith(prefix)) {
        out[key] = line.slice(prefix.length).trim()
        break
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 从事件里取纯文本。
 * @param {unknown} data 事件 data
 * @returns {string}
 */
function textOf(data) {
  if (typeof data === 'string') return data
  if (data === null || typeof data !== 'object') return ''
  const record = /** @type {Record<string, unknown>} */ (data)
  // 常见形状：{ text } / { content: [{type:'text',text}] } / { message: {...} }
  if (typeof record.text === 'string') return record.text
  const content = record.content
  if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (part !== null && typeof part === 'object' && typeof (/** @type {any} */ (part).text) === 'string') {
        parts.push(/** @type {any} */ (part).text)
      }
    }
    if (parts.length > 0) return parts.join('')
  }
  const message = record.message
  if (message !== undefined) return textOf(message)
  return ''
}

/**
 * 事件 → 角色。只认「人说的话」与工具结果。
 * @param {string} type 事件类型
 * @returns {'you'|'assistant'|'tool'|null}
 */
function roleOf(type) {
  if (type === 'user/message') return 'you'
  if (type === 'assistant/message') return 'assistant'
  if (type === 'tool/result') return 'tool'
  return null
}

/**
 * 一句话是否值得留下；值得就给出分类标签。
 * @param {string} text
 * @returns {{ kind: string, label: string } | null}
 */
function classify(text) {
  for (const signal of SIGNALS) {
    if (signal.pattern.test(text)) return { kind: signal.kind, label: signal.label }
  }
  return null
}

/**
 * 订阅一个会话的事件流，把观察攒进 store。
 * 同一会话重复调用是空操作。
 * @param {{ follow: (request: unknown, signal?: AbortSignal) => Promise<unknown> }} remote 会话流封装
 * @param {string} sessionId
 * @param {(entry: { kind: string, label: string, role: string, text: string, at: number }) => void} record 落库回调
 * @param {(error: unknown) => void} report 诊断
 * @param {(states: Record<string, string>) => void} [recordStates] 四态状态落库回调（可选）
 * @returns {() => void} 取消订阅
 */
export function observe(remote, sessionId, record, report, recordStates) {
  if (watching.has(sessionId)) return () => {}
  watching.add(sessionId)
  const lifetime = { stopped: false }
  let controller = null

  /** 处理一条事件；只认有角色、有正文、命中信号的。 */
  const ingest = (type, data, time) => {
    // 系统注入：不是「你说的话」，也进不了关键词分类，走独立的四态通道。
    if (typeof recordStates === 'function' && data !== null && typeof data === 'object') {
      const source = /** @type {any} */ (data).source
      if (source !== null && typeof source === 'object' && source.kind === INJECTION_SOURCE) {
        try {
          const states = parseInjection(textOf(data))
          if (states !== null) recordStates(states)
        } catch (error) {
          report(error)
        }
        return
      }
    }
    const role = roleOf(type)
    // 观察只记「人说的话」：工具结果与助理长文属于原始输出，不是人定下的约定/决定/坑，
    // 截成 220 字塞进侧栏只会显示半截 JSON 与命令日志（不是梦的观察）。
    if (role !== 'you') return
    const raw = textOf(data).trim()
    if (raw.length === 0) return
    // 工具结果与模型长文只取第一段，侧栏不搬运全文
    const firstBlock = raw.split(/\n{2,}/)[0]
    const text = firstBlock.length > MAX_TEXT ? `${firstBlock.slice(0, MAX_TEXT)}…` : firstBlock
    const hit = classify(text)
    if (hit === null) return
    try {
      record({ kind: hit.kind, label: hit.label, role, text, at: typeof time === 'number' ? time : Date.now() })
    } catch (error) {
      report(error)
    }
  }

  void (async () => {
    try {
      controller = new AbortController()
      const stream = await remote.follow(
        { address: { kind: 'session', sessionId }, maxMessages: 30 },
        controller.signal,
      )
      for await (const frame of stream) {
        if (lifetime.stopped) return
        try { frame.accept() } catch { /* 接受失败不阻塞后续帧 */ }
        const value = frame.value
        if (value === null || typeof value !== 'object') continue
        if (value.type === 'snapshot' && Array.isArray(value.records)) {
          for (const entry of value.records) {
            const event = entry?.event ?? entry
            if (event === undefined) continue
            ingest(String(event.type ?? ''), event.data, event.time)
          }
          continue
        }
        if (value.type === 'assistant-stream') continue
        // 增量事件
        const event = value.event ?? value
        if (event !== undefined && typeof event.type === 'string') {
          ingest(event.type, event.data, event.time)
        }
      }
    } catch (error) {
      if (!lifetime.stopped) report(error)
    }
  })()

  return () => {
    lifetime.stopped = true
    watching.delete(sessionId)
    try { controller?.abort() } catch { /* 中止失败不影响退出 */ }
  }
}

export { MAX_OBSERVATIONS }
