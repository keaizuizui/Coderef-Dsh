/**
 * 熔断器（circuit breaker，6.6.37 / 对标 RAGFlow `decision_breaker.go`）。
 *
 * 为什么要有：一个「可失败的判断」（例如读证据状态、将来可选的判断器）每次失败
 * 都白等超时——若它已经坏了，连续等下去只会拖慢每一轮，判出来的还是放行/跳过。
 * 所以连续失败到阈值就**打开熔断**：一段时间内直接跳过（= 回到没有这道门的旧行为），
 * 冷却结束后只放**一个探针**去试；成功就关闭恢复，失败就重新计时。
 *
 * 纪律：
 *   - 失败绝不丢证据、绝不改变默认行为——熔断打开时调用方按「不设门」继续；
 *   - 没有副作用（不记盘、不打印）；时间源可注入，测试可控；
 *   - `cooldownMs: 0` 是合法值（冷却结束立刻允许探针），不能被默认值吞掉。
 */

/**
 * @typedef {object} CircuitBreakerOptions
 * @property {number} [threshold] 连续失败几次打开熔断（默认 3，最小 1）
 * @property {number} [cooldownMs] 打开后冷却多久（默认 60000ms，允许 0）
 * @property {() => number} [now] 时间源（默认 Date.now）
 */

/**
 * @param {CircuitBreakerOptions} [options]
 */
export function createCircuitBreaker(options = {}) {
  const rawThreshold = Number(options?.threshold)
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1 ? Math.trunc(rawThreshold) : 3
  const rawCooldown = Number(options?.cooldownMs)
  const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.trunc(rawCooldown) : 60000
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()

  let failures = 0
  let open = false
  let openedAt = 0
  let probing = false

  /** 读时钟但绝不让它把熔断本身弄崩：时钟抛错按 0 处理。 */
  function clock() {
    try {
      const t = Number(now())
      return Number.isFinite(t) ? t : 0
    } catch {
      return 0
    }
  }

  return {
    /**
     * 本次调用能不能执行。未熔断 → true；熔断中 → 冷却到期后只放一个探针。
     * 注意：返回 true 的探针调用之后必须调用 recordSuccess() 或 recordFailure()。
     */
    allow() {
      if (!open) return true
      if (clock() - openedAt < cooldownMs) return false
      if (probing) return false
      probing = true
      return true
    },

    /** 调用成功：清零失败计数并关闭熔断。 */
    recordSuccess() {
      failures = 0
      open = false
      probing = false
      openedAt = 0
    },

    /** 调用失败：累计到阈值就打开；探针失败则重新打开并重新计时。 */
    recordFailure() {
      if (open) {
        // 探针失败（或熔断期间又报失败）：保持打开、重新计时。
        probing = false
        openedAt = clock()
        return
      }
      failures += 1
      if (failures >= threshold) {
        open = true
        probing = false
        openedAt = clock()
      }
    },

    /** 诊断快照。 */
    state() {
      return { open, failures, probing, openedAt, threshold, cooldownMs }
    },

    /** 手工复位（测试/重载时用）。 */
    reset() {
      failures = 0
      open = false
      openedAt = 0
      probing = false
    },
  }
}
