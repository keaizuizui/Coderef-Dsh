/**
 * 常驻触发表 + 「该不该醒」的唯一判据（Anthropic《Building always-on agents》五原语，
 * 只取「触发面」与「醒不醒」这一层，不引入守护进程/事件总线/数据库）。
 *
 * 背景结论（调研 ⑧b）：常驻不是进程常驻，是「短 run + 长睡眠」；插件能拿到的触发
 * 面很窄。所以这张表的价值不是「列出五个原语」，而是**每格要么指向一个已有实现，
 * 要么明确写「做不到」**，避免下次盘点又从零讨论。
 *
 * 同时把「醒不醒」的判断从 `resident/dream.js` 抽出来：原来扫描巡检、图谱、
 * 梦各写一套间隔判断，`dream` 修过的 bug（只写代码不说话 → 永远不醒）另外两条
 * 线并没有修。这里提供同一份 `createWakeGate`，谁要醒谁用它。
 */

/**
 * 常驻触发面体检表。`status` 三档：
 *   - implemented：已有代码，且有测试；
 *   - partial：有触发，但判据不完整（例如只有固定间隔，不看有没有新材料）；
 *   - not-doable：在插件形态下做不到，写清为什么，避免反复尝试。
 */
export const WAKE_TRIGGERS = Object.freeze([
  Object.freeze({
    id: 'pre-step',
    kind: 'event',
    source: '宿主 agent/pre-step',
    handler: 'src/index.js（createPreStepHandler + resident.schedule）',
    status: 'implemented',
    note: '唯一稳定的回合级触发点；每个回合最多注入一次。',
  }),
  Object.freeze({
    id: 'turn-end',
    kind: 'event',
    source: '回合结束（由 pre-step 的下一轮间接感知）',
    handler: 'src/resident/index.js（schedule/consolidate）',
    status: 'implemented',
    note: '宿主不给「回合结束」事件，只能在下一次 pre-step 时补做上一轮的整理。',
  }),
  Object.freeze({
    id: 'dream-timer',
    kind: 'timer',
    source: 'setTimeout 链（unref）',
    handler: 'src/resident/dream.js（startBackground）',
    status: 'implemented',
    note: '默认关闭，需 background:true；空跑零 LLM 成本靠 hasFreshMaterial 判据。',
  }),
  Object.freeze({
    id: 'scan-interval',
    kind: 'timer',
    source: '固定间隔（默认 5 分钟）',
    handler: 'src/resident/scan-probe.js（refresh）',
    status: 'partial',
    note: '只看时间，不看有没有新材料；模型只写代码不说话时可能一直不醒。',
  }),
  Object.freeze({
    id: 'graph-watch',
    kind: 'fs-event',
    source: 'fs.watch 文件事件',
    handler: 'src/graph/keeper.js',
    status: 'implemented',
    note: '图谱保鲜走文件事件，代价低，可常开。',
  }),
  Object.freeze({
    id: 'tool-result',
    kind: 'event',
    source: '工具结果事件（tools/result）',
    handler: '—',
    status: 'not-doable',
    note: 'dsh 当前不向 Host 插件暴露工具结果事件；跨调用判据因此只能「判不了即跳过」，'
      + '不能声称知道上一次调用失败。',
  }),
  Object.freeze({
    id: 'webhook',
    kind: 'event',
    source: '外部 webhook',
    handler: '—',
    status: 'not-doable',
    note: '插件没有独立监听端口与生命周期，接 webhook 等于自起第二个产品。',
  }),
])

/**
 * @returns {Array<{ id: string, kind: string, status: string }>} 体检表摘要（只读拷贝）
 */
export function triggerTable() {
  return WAKE_TRIGGERS.map(trigger => ({
    id: trigger.id,
    kind: trigger.kind,
    status: trigger.status,
  }))
}

/**
 * 一句人读摘要：已实现几项、部分几项、做不到几项。
 * @returns {string}
 */
export function summarizeTriggers() {
  const count = status => WAKE_TRIGGERS.filter(trigger => trigger.status === status).length
  return `${WAKE_TRIGGERS.length} 个触发面：已实现 ${count('implemented')}、部分 ${count('partial')}、做不到 ${count('not-doable')}`
}

/**
 * 「该不该醒」的唯一判据。
 *
 * 与 `resident/dream.js` 原来的三段判断逐字同义，只是抽出来共用：
 *   1. 有对话（dirty）：静默够久，或连续活动超过上限 → 醒；
 *   2. 只有外部材料（external）：写完停手够久，或连续动手超过上限 → 醒；
 *   3. 都没有 → 不醒（零成本）。
 *
 * 为什么不能只看时间：长期不编程时按时间醒就是纯烧钱；高强度编程时按时间醒会
 * 整理到半成品。这是梦的 bug 单里最贵的一条。
 *
 * @param {{ quietMs?: number, maxActiveMs?: number, now?: () => number }} [options]
 */
export function createWakeGate({ quietMs = 30 * 60_000, maxActiveMs = 4 * 3600_000, now = () => Date.now() } = {}) {
  let dirty = false
  let lastActivityAt = 0
  let activeSince = 0
  let externalMaterial = false
  let lastExternalAt = 0
  let externalSince = 0

  return {
    /**
     * 记一次活动：有对话就有新材料。
     * @param {string} [kind] 只用于调用方日志
     */
    markActivity(kind = 'turn') {
      void kind
      const at = now()
      if (!dirty) {
        dirty = true
        activeSince = at
      }
      lastActivityAt = at
    },

    /**
     * 记一次「对话之外动了这个项目」。
     * @param {string} [kind]
     */
    markExternal(kind = 'write') {
      void kind
      const at = now()
      // 连续动手的起点只在整段活动的第一次记下；之后每次写只刷新 lastExternalAt。
      if (!externalMaterial) externalSince = at
      externalMaterial = true
      lastExternalAt = at
    },

    /**
     * @returns {boolean} 该不该去问内核 `due()`
     */
    shouldWake() {
      const at = now()
      const overrun = activeSince > 0 && at - activeSince >= maxActiveMs
      if (dirty) {
        // 对话之后又动了文件：静默必须从**最后一次活动**算起。
        // 只看 lastActivityAt 会在「说一句、然后埋头改两小时代码」的中间醒来，
        // 整理的还是半成品——这正是 maxActiveMs 兜底要防、却被对话标记
        // 提前满足的那条路。
        const lastTouched = Math.max(lastActivityAt, lastExternalAt)
        return at - lastTouched >= quietMs || overrun
      }
      if (externalMaterial) {
        const sinceWrite = at - lastExternalAt
        if (sinceWrite >= quietMs) return true
        return externalSince > 0 && at - externalSince >= maxActiveMs
      }
      return false
    },

    /**
     * 一次整理已经发生：清标记，保留时间戳（下一次静默判断仍以最后一次活动为起点）。
     */
    reset() {
      dirty = false
      externalMaterial = false
      externalSince = 0
      activeSince = 0
    },

    /** @returns {{ dirty: boolean, external: boolean, lastActivityAt: number, lastExternalAt: number }} 只读状态 */
    state() {
      return { dirty, external: externalMaterial, lastActivityAt, lastExternalAt }
    },
  }
}
