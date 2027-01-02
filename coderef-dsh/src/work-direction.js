/**
 * 工作方向开关适配（issue #38）：让 dsh-skill-center 的「工作方向」决定 CodeRef 是否工作。
 *
 * 宿主（dsh-skill-center）可选地提供 Cordis 服务 `workDirection`：
 *
 *   ctx.provide('workDirection', {
 *     get(),              // 'coding' | 'writing' | 'all' | 未来的其它方向
 *     isProgramming(),    // 可选：返回 boolean；给了就以它为准（支持未来非编程方向）
 *     onChange(listener)  // 返回取消订阅函数；回调里再调 get()/isProgramming()
 *   })
 *
 * 也支持宿主改发事件 `work-direction/change`（不必强依赖，收不到就靠 pre-step 入口同步）。
 *
 * 方向语义（与 issue 回复口径一致）：
 *   - `coding` / `all`  → 正常工作（active）；
 *   - `writing`         → 停用 CodeRef（inactive）：注销全部工具与守卫、跳过 pre-step 注入；
 *   - 服务缺失 / 取不到值 / 未知字符串 → 保持现状（active），只提醒一次，绝不抛错；
 *   - 服务提供 `isProgramming()` 时以其 boolean 为准；
 *   - 服务在 apply 之后才出现或改值：`active()`/`direction()` 读取时轻量重算，pre-step 入口也会
 *     显式 `sync()`，下一轮即恢复到正确状态。
 *   - 静态兜底：`options.workDirection`（默认不设=按 coding 处理）；服务存在时服务优先；
 *     非法配置值回退 coding 并 warn。
 *
 * 运行时切换依赖宿主 DSH 0.4 的 `ctx.tools.register(definition)` / `ctx.tools.guard(guard)`
 * 返回的精确注销 disposer：停用时逐个调用，恢复时按原注册顺序重新登记。
 * 停用期间新发起的注册只缓存、不落到宿主；恢复时才真正注册。
 */
import { readService } from './skill/host.js'

export const WORK_DIRECTION_SERVICE = 'workDirection'
export const WORK_DIRECTION_EVENT = 'work-direction/change'
/** 已知方向取值；未来方向字符串不认识时按「保持现状」处理（除非服务给了 isProgramming）。 */
export const WORK_DIRECTIONS = Object.freeze(['coding', 'writing', 'all'])
/** 视为「编程/照常工作」的方向。 */
const PROGRAMMING_DIRECTIONS = new Set(['coding', 'all'])

/**
 * 归一静态配置 `options.workDirection`。
 * 配错不抛：退回 coding 并给一条 warning（与 config.js 的 confirm/auditAuto 同一原则）。
 *
 * @param {unknown} raw
 * @returns {{ value: 'coding'|'writing'|'all', warning: string }}
 */
export function normalizeWorkDirectionOption(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: 'coding', warning: '' }
  const value = String(raw).trim().toLowerCase()
  if (WORK_DIRECTIONS.includes(value)) return { value: /** @type {any} */ (value), warning: '' }
  return {
    value: 'coding',
    warning: `workDirection 只能是 ${WORK_DIRECTIONS.join(' / ')}（不设=按 coding 处理），收到 ${JSON.stringify(raw)}；已按 coding 处理`,
  }
}

/**
 * @param {any} definition
 * @returns {string}
 */
function toolNameOf(definition) {
  const name = definition?.name
  return typeof name === 'string' && name.length > 0 ? name : '(未命名工具)'
}

/**
 * @typedef {{ kind: 'tool'|'guard', payload: any, label: string, registered: boolean, dispose: Function|null }} GateEntry
 */

/**
 * 工作方向网关：统一托管 CodeRef 的工具注册、守卫注册与启停状态。
 *
 * @param {{ ctx: any, options?: any, log?: any }} config
 */
export function createWorkDirectionGate({ ctx, options = {}, log } = {}) {
  const option = normalizeWorkDirectionOption(options?.workDirection)
  const fallback = option.value
  /** 每条只提醒一次：未知方向/读取失败不该每轮 pre-step 刷一行日志。 */
  const warned = new Set()
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    log?.warn?.(`coderef-dsh: ${message}`)
  }
  const debugOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    log?.debug?.(`coderef-dsh: ${message}`)
  }
  if (option.warning.length > 0) warnOnce('option', option.warning)

  /** @type {GateEntry[]} 按注册顺序保存；工具与守卫共用一张表，恢复时各自按原顺序重挂。 */
  const entries = []
  /** @type {Set<(state: { active: boolean, direction: string, source: string }) => void>} */
  const listeners = new Set()
  /** @type {Function[]} ctx.on 等外部订阅的退订函数 */
  const unsubs = []
  let closed = false
  /** 已订阅 onChange 的服务对象（按身份比较，换对象时退旧订新）。 */
  let boundService
  /** @type {Function|null} */
  let boundServiceUnsub = null
  // 是否正处在服务自己的 onChange 通知回调里（防止代理对象在通知期间被反复重订）。
  let inServiceNotify = false
  /**
   * 工具暴露策略：`(name) => boolean`；null=全部工具（默认，旧行为）。只作用于工具，不改守卫。
   */
  let toolFilter = null

  /** 最近一次解析出的方向状态。 */
  let state = /** @type {{ active: boolean, direction: string, source: string }} */ ({
    active: true,
    direction: fallback,
    source: 'default',
  })
  /** 宿主侧此刻是否处于「已注册」状态（与 state.active 经 sync 保持一致）。 */
  let appliedActive = true

  /**
   * 读宿主提供的工作方向服务（永不抛）。走全仓统一的 readService：
   * 先 reflect.get(name,false)、再 ctx.get(name)、最后直接读属性，各层都吞异常。
   * @returns {any}
   */
  function readWorkDirectionService() {
    try {
      const service = readService(ctx, WORK_DIRECTION_SERVICE)
      return service === null || service === undefined ? undefined : service
    } catch {
      return undefined
    }
  }

  /**
   * 判断两次读到的服务是不是同一个：有些宿主每次 ctx.get 都返回新的代理对象，
   * 方法身份一致就当作同一服务，避免每次 sync 都退订再重订。
   * @param {any} a
   * @param {any} b
   * @returns {boolean}
   */
  function isSameService(a, b) {
    // 6.7.1：只认对象身份。以前按方法身份判同——同一服务类的两个实例方法引用相同，
    // 换了实例会被误当「同一个服务」不重订 onChange（收不到方向变化）。宿主每次返回新
    // 代理时退旧订新一遍即可（监听器数量仍是 1，不泄漏）。
    return a === b
  }

  /**
   * 两个服务对象是否只是「方法身份相同」的代理（同一目标的不同代理）。
   * 只用于通知回调期间的防抖判断（见 bindService 的 6.7.3 说明）。
   * @param {any} a
   * @param {any} b
   * @returns {boolean}
   */
  function sameServiceMethods(a, b) {
    if (a === null || a === undefined || b === null || b === undefined) return false
    if (typeof a !== 'object' || typeof b !== 'object') return false
    return a.get === b.get && a.onChange === b.onChange && a.isProgramming === b.isProgramming
  }

  /**
   * 订阅服务自身的 onChange（每个服务只订一次；回调里的异常不外溢）。
   * @param {any} service
   */
  function bindService(service) {
    if (isSameService(service, boundService)) {
      boundService = service
      return
    }
    // 6.7.3（review 修复）：宿主每次 ctx.get 返回新代理（方法身份相同）时，如果正处在
    // 服务自己的 onChange 回调里，就先不重订——在「遍历活监听集合」的宿主上，退订 + 重订
    // 会把新监听插进正在遍历的集合里，可能无限循环 / 卡死方向切换。回调结束后的正常
    // sync（下一轮 pre-step 入口等）再退旧订新。
    if (inServiceNotify && sameServiceMethods(service, boundService)) {
      boundService = service
      return
    }
    if (typeof boundServiceUnsub === 'function') {
      try { boundServiceUnsub() } catch { /* 退订失败不影响重新订阅 */ }
      boundServiceUnsub = null
    }
    boundService = service
    if (typeof service?.onChange !== 'function') return
    try {
      const off = service.onChange(() => {
        inServiceNotify = true
        try {
          sync()
        } catch { /* 监听回调异常绝不回抛给宿主 */ } finally {
          inServiceNotify = false
        }
      })
      if (typeof off === 'function') boundServiceUnsub = off
    } catch (error) {
      warnOnce('onChange-throw', `订阅 workDirection.onChange 失败（已忽略）：${String(error?.message ?? error)}`)
    }
  }

  /**
   * 尽力读出方向文本，只用于日志/状态展示（不告警、不决定启停）。
   * @param {any} service
   * @returns {string}
   */
  function directionTextOf(service) {
    try {
      const raw = typeof service?.get === 'function' ? service.get() : undefined
      return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    } catch {
      return ''
    }
  }

  /**
   * 解析「此刻应当处于什么状态」。纯计算（唯一副作用是按需订阅服务的 onChange）。
   * @returns {{ active: boolean, direction: string, source: string }}
   */
  function resolve() {
    const service = readWorkDirectionService()
    if (service !== undefined) {
      bindService(service)

      // isProgramming() 优先：服务明确回答了「当前是不是编程方向」，就听它的
      // （这样未来新增的非编程方向不必让 CodeRef 逐个认识方向名字）。
      if (typeof service.isProgramming === 'function') {
        let flag
        let answered = false
        try {
          flag = service.isProgramming()
          answered = typeof flag === 'boolean'
        } catch (error) {
          warnOnce('isProgramming-throw', `workDirection.isProgramming() 读取失败（${String(error?.message ?? error)}），退回按 get() 判断`)
        }
        if (answered) {
          return { active: flag, direction: directionTextOf(service), source: 'service.isProgramming' }
        }
        if (flag !== undefined) {
          warnOnce('isProgramming-type', `workDirection.isProgramming() 未返回布尔值（收到 ${JSON.stringify(flag)}），退回按 get() 判断`)
        }
      }

      // 没有 isProgramming() 或它没给出布尔值：按 get() 的字符串判。
      let raw
      let readOk = true
      if (typeof service.get === 'function') {
        try {
          raw = service.get()
        } catch (error) {
          readOk = false
          warnOnce('get-throw', `workDirection.get() 读取失败（${String(error?.message ?? error)}），按配置 workDirection=${fallback} 处理`)
        }
      } else {
        readOk = false
        debugOnce('no-get', `workDirection 服务没有 get()，按配置 workDirection=${fallback} 处理`)
      }
      if (readOk && typeof raw === 'string') {
        const direction = raw.trim().toLowerCase()
        if (PROGRAMMING_DIRECTIONS.has(direction)) return { active: true, direction, source: 'service' }
        if (direction === 'writing') return { active: false, direction, source: 'service' }
        if (direction.length > 0) {
          // 未知字符串：不猜它是不是编程方向，保持现状（CodeRef 正常工作）。
          warnOnce(`unknown:${direction}`, `workDirection 服务返回未知方向 ${JSON.stringify(raw)}，保持现状（CodeRef 照常工作）`)
          return { active: true, direction, source: 'service-unknown' }
        }
      }
      if (readOk && (raw === undefined || raw === null || raw === '')) {
        debugOnce('empty', `workDirection 服务未给出方向，按配置 workDirection=${fallback} 处理`)
      } else if (readOk) {
        warnOnce('get-type', `workDirection.get() 未返回字符串（收到 ${JSON.stringify(raw)}），按配置 workDirection=${fallback} 处理`)
      }
    }

    // 静态兜底：没有服务（或服务给不出方向）时按配置，默认 coding。
    return fallback === 'writing'
      ? { active: false, direction: 'writing', source: 'config' }
      : { active: true, direction: fallback, source: 'config' }
  }

  /**
   * 这条工具是否被策略允许暴露；策略缺失/抛错一律放行（fail-open：不掉工具）。
   * @param {any} definition
   * @returns {boolean}
   */
  function allowedByToolPolicy(definition) {
    if (toolFilter === null) return true
    try {
      return toolFilter(toolNameOf(definition)) !== false
    } catch {
      return true
    }
  }

  /** 策略变更后，把当前 active 状态下的工具暴露面对齐（隐藏已挂的、补挂被允许的）。 */
  function applyToolPolicyNow() {
    if (closed || appliedActive !== true) return
    for (const entry of entries) {
      if (entry.kind !== 'tool') continue
      const allow = allowedByToolPolicy(entry.payload)
      if (allow && entry.registered !== true) {
        registerEntry(entry)
      } else if (!allow && entry.registered === true) {
        entry.registered = false
        const dispose = entry.dispose
        entry.dispose = null
        if (typeof dispose === 'function') {
          try { dispose() } catch (error) {
            log?.warn?.(`coderef-dsh: 按策略隐藏 ${entry.label} 时注销失败（已忽略）：${String(error?.message ?? error)}`)
          }
        }
      }
    }
  }

  /**
   * 设置工具暴露策略（6.6.38）；传非函数 = 取消策略（全部暴露）。
   * 幂等：重复设置同一判定会按当前注册状态对齐，不重复注册。
   * @param {Function|null} fn `(toolName) => boolean`
   */
  function setToolFilter(fn) {
    toolFilter = typeof fn === 'function' ? fn : null
    applyToolPolicyNow()
  }

  /** @returns {{ tools: number, guards: number }} 当前仍注册在宿主上的条目数。 */
  function registeredCounts() {
    let tools = 0
    let guards = 0
    for (const entry of entries) {
      if (entry.registered !== true) continue
      if (entry.kind === 'tool') tools += 1
      else guards += 1
    }
    return { tools, guards }
  }

  /**
   * 调一次宿主注册接口，把返回的 disposer 记到条目上。
   * @param {GateEntry} entry
   * @returns {any} 宿主原始返回值（可能是 disposer，也可能是 undefined）
   */
  function callHost(entry) {
    if (entry.kind === 'tool') {
      const register = ctx?.tools?.register
      if (typeof register !== 'function') throw new Error('ctx.tools.register 不可用')
      return ctx.tools.register(entry.payload)
    }
    const guard = ctx?.tools?.guard
    if (typeof guard !== 'function') throw new Error('ctx.tools.guard 不可用')
    return ctx.tools.guard(entry.payload)
  }

  /**
   * 恢复时登记一条：失败只 warn 并保留条目（下次恢复还能再试），绝不影响其它条目。
   * @param {GateEntry} entry
   * @returns {boolean}
   */
  function registerEntry(entry) {
    try {
      const result = callHost(entry)
      entry.dispose = typeof result === 'function' ? result : null
      entry.registered = true
      return true
    } catch (error) {
      entry.dispose = null
      entry.registered = false
      log?.warn?.(`coderef-dsh: ${entry.label} 注册失败（已隔离，不影响其它）：${String(error?.message ?? error)}`)
      return false
    }
  }

  /**
   * 停用：注销全部已注册的条目（工具与守卫），顺序与注册一致；单个 disposer 抛错不影响其它。
   * @param {string} direction
   */
  function suspend(direction) {
    appliedActive = false
    let tools = 0
    let guards = 0
    let stuck = 0
    for (const entry of entries) {
      if (entry.registered !== true) continue
      const dispose = entry.dispose
      if (typeof dispose !== 'function') {
        // 6.7.1：宿主没返回 disposer → 这条无法注销；保持 registered=true（不谎报 0），只提醒一次。
        stuck += 1
        continue
      }
      entry.registered = false
      entry.dispose = null
      try {
        dispose()
      } catch (error) {
        log?.warn?.(`coderef-dsh: 停用 ${entry.label} 时注销失败（已忽略）：${String(error?.message ?? error)}`)
      }
      if (entry.kind === 'tool') tools += 1
      else guards += 1
    }
    if (stuck > 0) {
      warnOnce('no-disposer', `宿主未返回注销 disposer：${stuck} 条工具/守卫停用后仍留在宿主上（运行时切换需 DSH 0.4+）`)
    }
    log?.info?.(`coderef-dsh: 工作方向=${direction}（非编程）：已停用 CodeRef，注销 ${tools} 条工具、${guards} 条守卫${stuck > 0 ? `（另有 ${stuck} 条无 disposer、无法注销）` : ''}，跳过 pre-step 注入`)
  }

  /**
   * 恢复：按原注册顺序把未注册的条目重新登记到宿主。
   * @param {string} direction
   */
  function resume(direction) {
    appliedActive = true
    let tools = 0
    let guards = 0
    for (const entry of entries) {
      if (entry.registered === true) continue
      // 工具策略（6.6.38）：被策略隐藏的工具在恢复时也不挂（等策略放开再挂）。
      if (entry.kind === 'tool' && !allowedByToolPolicy(entry.payload)) continue
      if (registerEntry(entry) !== true) continue
      if (entry.kind === 'tool') tools += 1
      else guards += 1
    }
    log?.info?.(`coderef-dsh: 工作方向=${direction}：已恢复 CodeRef，重新注册 ${tools} 条工具、${guards} 条守卫`)
  }

  /**
   * 重算方向并在状态翻转时真正注销/重挂。幂等：重复调用不重复注册、不丢条目。
   * @returns {boolean} 当前是否 active
   */
  function sync() {
    if (closed) return state.active
    let next
    try {
      next = resolve()
    } catch (error) {
      // 解析层已经尽量不抛；真抛了也保持上一状态，不改注册面。
      warnOnce('resolve-throw', `解析工作方向失败（保持上一状态）：${String(error?.message ?? error)}`)
      next = state
    }
    const prev = state
    state = {
      active: next.active !== false,
      direction: typeof next.direction === 'string' ? next.direction : '',
      source: typeof next.source === 'string' ? next.source : 'unknown',
    }
    if (state.active !== appliedActive) {
      if (state.active) resume(state.direction)
      else suspend(state.direction)
    }
    if (state.active !== prev.active || state.direction !== prev.direction) {
      for (const listener of [...listeners]) {
        try {
          listener({ active: state.active, direction: state.direction, source: state.source })
        } catch (error) {
          log?.debug?.(`coderef-dsh: workDirection 监听回调抛错（已忽略）：${String(error?.message ?? error)}`)
        }
      }
    }
    return state.active
  }

  /**
   * 登记一条模型可见工具。active 时立即交给宿主并保存 disposer；
   * inactive 时只缓存（等恢复时再注册），返回 false。
   * 首次注册失败会原样抛出：调用方（index.js）据此记 degradations，与接入前一致。
   *
   * @param {any} definition
   * @returns {boolean} 是否已真正注册到宿主
   */
  function registerTool(definition) {
    if (closed) return false
    /** @type {GateEntry} */
    const entry = {
      kind: 'tool',
      payload: definition,
      label: `工具 ${toolNameOf(definition)}`,
      registered: false,
      dispose: null,
    }
    entries.push(entry)
    if (appliedActive !== true) {
      log?.debug?.(`coderef-dsh: ${entry.label} 暂缓注册（工作方向非编程，待恢复）`)
      return false
    }
    // 工具策略（6.6.38）：策略未选中的工具只入表、不注册到宿主（等 setToolFilter 放开时再挂）。
    if (!allowedByToolPolicy(definition)) {
      log?.debug?.(`coderef-dsh: ${entry.label} 未暴露（工具策略未选中）`)
      return false
    }
    try {
      const result = callHost(entry)
      entry.dispose = typeof result === 'function' ? result : null
      entry.registered = true
      return true
    } catch (error) {
      // 首次注册失败：不留在表里（恢复时不该重试一份宿主已拒收的 schema），原样上抛。
      const index = entries.indexOf(entry)
      if (index >= 0) entries.splice(index, 1)
      throw error
    }
  }

  /**
   * 登记一条工具守卫（写守卫/角色守卫/人闸/参数判据都走这里）。
   * active 时立即交给宿主；inactive 时只缓存。注册失败只 warn 并隔离。
   *
   * @param {Function} guard
   * @returns {boolean} 是否已真正注册到宿主
   */
  function registerGuard(guard) {
    if (closed) return false
    if (typeof guard !== 'function') {
      log?.warn?.('coderef-dsh: 守卫注册被跳过：guard 不是函数')
      return false
    }
    let ordinal = 0
    for (const entry of entries) if (entry.kind === 'guard') ordinal += 1
    /** @type {GateEntry} */
    const entry = {
      kind: 'guard',
      payload: guard,
      label: `守卫#${ordinal + 1}`,
      registered: false,
      dispose: null,
    }
    entries.push(entry)
    if (appliedActive !== true) {
      log?.debug?.(`coderef-dsh: ${entry.label} 暂缓注册（工作方向非编程，待恢复）`)
      return false
    }
    return registerEntry(entry)
  }

  /**
   * 订阅网关自身的状态变化（active/direction 改变时回调）；返回退订函数。
   * @param {(state: { active: boolean, direction: string, source: string }) => void} listener
   * @returns {() => void}
   */
  function onChange(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  /** 是否处于工作状态。读取时会先做一次轻量重算（服务改值但没发通知也能跟上）。 */
  function active() {
    try { sync() } catch { /* 保持上一状态 */ }
    return state.active
  }

  /** 当前方向（原始取值，如 coding / writing / all / 未来方向串）。同样先轻量重算。 */
  function direction() {
    try { sync() } catch { /* 保持上一状态 */ }
    return state.direction
  }

  /** 诊断/测试用快照。 */
  function status() {
    const counts = registeredCounts()
    return {
      active: state.active,
      appliedActive,
      direction: state.direction,
      source: state.source,
      fallback,
      closed,
      tools: {
        total: entries.filter(entry => entry.kind === 'tool').length,
        registered: counts.tools,
        hidden: entries.filter(entry => entry.kind === 'tool' && entry.registered !== true && !allowedByToolPolicy(entry.payload)).length,
      },
      guards: { total: entries.filter(entry => entry.kind === 'guard').length, registered: counts.guards },
    }
  }

  /** 关闭：退订全部外部订阅并注销仍注册在宿主上的条目（插件卸载/effect 清理时调用）。 */
  function close() {
    if (closed) return
    closed = true
    for (const off of unsubs.splice(0)) {
      try { off() } catch { /* 退订失败不影响关闭 */ }
    }
    if (typeof boundServiceUnsub === 'function') {
      try { boundServiceUnsub() } catch { /* 同上 */ }
      boundServiceUnsub = null
    }
    boundService = undefined
    for (const entry of entries) {
      if (entry.registered !== true) continue
      entry.registered = false
      const dispose = entry.dispose
      entry.dispose = null
      if (typeof dispose !== 'function') continue
      try {
        dispose()
      } catch (error) {
        log?.debug?.(`coderef-dsh: 关闭时注销 ${entry.label} 失败（已忽略）：${String(error?.message ?? error)}`)
      }
    }
    listeners.clear()
  }

  // 事件通道（可选）：宿主改发 `work-direction/change` 时同步一次；不依赖它也能靠 pre-step 入口同步。
  try {
    if (typeof ctx?.on === 'function') {
      const off = ctx.on(WORK_DIRECTION_EVENT, () => {
        try { sync() } catch { /* 事件回调异常不外溢 */ }
      })
      if (typeof off === 'function') unsubs.push(off)
    }
  } catch (error) {
    debugOnce('event-bind', `订阅 ${WORK_DIRECTION_EVENT} 事件失败（已忽略，仍按 pre-step 同步）：${String(error?.message ?? error)}`)
  }

  // 卸载清理：Cordis 注入的 ctx.effect 在卸载时调用返回的 disposer。
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => { close() })
    }
  } catch (error) {
    debugOnce('effect-bind', `注册工作方向网关清理失败（已忽略）：${String(error?.message ?? error)}`)
  }

  // 初始解析：apply 时读一次服务；拿不到就按静态配置/默认 coding。
  state = resolve()
  appliedActive = state.active
  if (state.active !== true) {
    log?.info?.(`coderef-dsh: 工作方向=${state.direction || fallback}（${state.source}，非编程）：CodeRef 已停用，不注册工具/守卫，跳过 pre-step 注入`)
  } else if (state.source !== 'config' || state.direction !== 'coding') {
    log?.info?.(`coderef-dsh: 工作方向=${state.direction || '(未命名)'}（${state.source}）：CodeRef 照常工作`)
  }

  return {
    active,
    direction,
    sync,
    status,
    close,
    onChange,
    registerTool,
    registerGuard,
    setToolFilter,
  }
}
