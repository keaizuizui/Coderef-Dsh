/**
 * Deniability gate: a pure judgement on whether a candidate may deny a tool call.
 *
 * A guard has no "allow" result, so anything that reaches it decides on refusal.
 * That makes the bar for reaching it a separate, testable question: only a
 * deterministic source may refuse. Dreams produce hypotheses, not observations,
 * so they are barred here regardless of how confident they sound.
 *
 * This module is intentionally detached from `ctx.tools.guard()`: it is the
 * contract, not a call site. Callers opt in explicitly.
 *
 * ── 现状（2026-12-07 核实，重要，别被上面的条文误导）──────────────────
 *
 * **这道闸目前没有生效，因为没有任何地方调它。**
 *
 *   - 生产代码里 `assertDeniable` 的调用点：0 处
 *   - 现有 8 道 guard 里读「梦」的：0 个
 *
 * 所以现在梦**压根不能**拦任何工具调用。它安全，不是因为这道闸管住了它，
 * 而是因为根本没接线。这两件事长得很像、含义完全不同：
 * 前者是「防住了」，后者是「门还没装」。
 *
 * **这个文件的价值不在当下，在将来那一刻。**
 *
 * 梦有三种身份（见 mods/coderef-dsh-定义.md §3），其中最被低估的是「守卫」：
 * 它的结论变成 guard 的拒绝理由，梦就不再是「一个会说话的窗口」，
 * 而是「能让编程 AI 停下来的东西」。那是最有力量、也最危险的一刻。
 *
 * 危险在于：梦的判断是**假设**，不是观察。如果有一天真把梦接进 guard，
 * 而在那一刻忘了加这道闸，用户就会被一个没根据的猜测拦住，且无从申诉。
 * 这份规则就是为那一刻准备的防错垫——**接线的人必须先过这关**。
 *
 * 所以：删掉它等于把防错责任交给未来那个接线的人；留着但它若被当成
 * 「已经生效的保护」则是另一种误导。两种误导里，后一种更常见，
 * 所以这段话写在这里，而不是只写在文档里。
 *
 * **将来真要接线时，条件在这三条：**
 *   1. 梦的输出必须先变成确定性观察（带走 `file:` / `git:` / `audit:` 证据），
 *      或经 `verify_findings` 升格为人 / 意图认可的结论；
 *   2. 接线点必须显式调 `assertDeniable`，不能靠「反正有闸」的默认假设；
 *   3. `test/deniable.mjs` 那 13 条负向测试必须原样保留——
 *      它们钉住的正是「梦说自己很确定也不算数」。
 */

/**
 * Origins permitted to deny a tool call. Kept as a literal so a reviewer can see
 * the allowlist without reading the branches below.
 * @type {readonly string[]}
 */
export const DENIABLE_ORIGINS = ['intent', 'builtin']

/**
 * 接线状态：一份能被断言的「没生效」。
 *
 * 结论是 (b) 保留但不接线：梦只产假设，架构上刻意不让它有拦截权，所以
 * 现在没有任何 guard 读本模块。只写注释不够——注释会被当成过期文档，
 * 后来的人看到 `deniable.js` 会以为它在生效。所以把状态做成常量：
 * `test/deniable.mjs` 会同时断言 `wired === false` 与「src 里除本文件外
 * 0 处引用」，两边只要有一边变了，测试就红，接线的人必须回来改这里。
 *
 * 真接线时要满足的三条写在文件头（确定性证据 / 显式调用 / 保留负向测试）。
 * @type {{ wired: false, reason: string }}
 */
export const DENIABLE_STATUS = Object.freeze({
  wired: false,
  reason: '梦是假设不是观察，架构上刻意不让它获得拦截权；当前没有 guard 引用本模块，这是有意的，不是漏接。',
})

/**
 * @typedef {object} DenialCandidate
 * @property {'intent' | 'builtin' | 'dream' | string} [origin]
 * @property {'rule' | 'pitfall' | 'association' | 'observation' | 'hypothesis' | 'advice' | string} [kind]
 * @property {'certain' | 'likely' | 'speculative' | string} [confidence]
 * @property {string[]} [evidence] references shaped as `file:`, `git:`, `audit:`, `seed:`, `dispatch:`
 */

/**
 * @typedef {object} Deniability
 * @property {boolean} deniable whether this candidate may deny a tool call
 * @property {string} reason human-readable justification, non-empty in every branch
 */

/**
 * Decide whether a candidate may deny a tool call.
 *
 * Order is priority: the first matching branch returns. The dream branch comes
 * first on purpose — an observation that came out of a dream is still a
 * hypothesis, so `kind: 'observation'` and `confidence: 'certain'` cannot lift
 * the bar. Loosening that requires editing this branch and the negative tests
 * in `test/deniable.mjs`; one without the other is caught by the suite.
 *
 * @param {DenialCandidate | null | undefined} candidate
 * @returns {Deniability}
 */
export function assertDeniable(candidate) {
  const input = candidate !== null && typeof candidate === 'object' ? candidate : {}
  const origin = input.origin

  if (origin === 'dream') {
    return {
      deniable: false,
      reason: '梦只产假设，不得获得拒绝权：无论 kind 与 confidence 如何，梦的输出都不能作为拒绝工具调用的依据。',
    }
  }

  if (origin === 'builtin') {
    return {
      deniable: true,
      reason: '内建判据是确定性观察（如 CHANGE-01 删除测试文件），可以作为拒绝依据。',
    }
  }

  if (origin === 'intent') {
    if (input.kind !== 'rule') {
      return {
        deniable: false,
        reason: `意图只有在被编译成确定性断言（kind=rule）时才能拒绝；当前 kind=${String(input.kind ?? '缺失')}，不构成可判定条件。`,
      }
    }
    if (!hasEvidence(input.evidence)) {
      return {
        deniable: false,
        reason: '意图缺少证据（evidence 为空），没有证据的意图不构成可判定条件，不得拒绝。',
      }
    }
    return {
      deniable: true,
      reason: '意图已编译为规则并附有证据，构成确定性断言，可以作为拒绝依据。',
    }
  }

  return {
    deniable: false,
    reason: `未知来源（origin=${String(origin ?? '缺失')}）不得拒绝工具调用。`,
  }
}

/**
 * Evidence must contain at least one non-empty string reference.
 * @param {unknown} evidence
 * @returns {boolean}
 */
function hasEvidence(evidence) {
  if (!Array.isArray(evidence)) return false
  return evidence.some(item => typeof item === 'string' && item.trim().length > 0)
}
