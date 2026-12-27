/**
 * 治理确认的人闸：把问题标成「已确认」必须是**人**做的决定，不能由 AI 自己拍。
 *
 * 为什么需要这道闸（这是实测发现的问题）：
 * `coderef_gov_transition` 是唯一能改治理状态的入口，但它**没有任何角色检查**。
 * 也就是说 AI 可以自己调它，把一条「发现」标成「已确认」——
 * 而「确认」这个词的全部含义就是「人看过、认可这个判断」。
 * 一旦 AI 能自签，台账上的「已确认」就等于「AI 觉得对」，这张台账从此失去意义。
 *
 * 设计上刻意只卡两件事：
 *   1. 把项推进到 Confirmed（或更后面）——这是「认可这个发现」
 *   2. 豁免（Rejected）——这是「判定它是误报」，同样是人才能做的判断
 *
 * 其余动作（改优先级、改负责人、改备注）不卡：那些是登记信息，不是判断。
 * 卡得太宽会把工具变得没法用，人反而不愿意用——闸的目的是让人负责，不是让人放弃。
 *
 * 同一类「只有人能做的判断」还包括 `coderef_retrofit_sign` 的 mode=sign（专项改造的「签字」）：
 * 它和「把项标成已确认」是同一个含义——人看过、认可这一步。AI 也不能代签（preview 只看，不拦）。
 */

/** 只有这些目标状态属于「人在判断」。 */
const HUMAN_ONLY_STATES = new Set(['Confirmed', 'Fixing', 'Verified', 'Archived'])

/**
 * @param {object} options
 * @param {(exec: any) => string} options.mappedRoleFor 当前调用者的角色（人/机器）
 * @param {string[]} [options.humanRoles] 算「人」的角色名
 * @param {() => boolean} [options.hasRoleSystem] 有没有配角色体系（默认没配 = 这道闸不生效）
 * @param {boolean | (() => boolean)} [options.forbidSelfSign] strict 模式：没配角色体系时**拒绝**而不是放行；可传函数以支持配置页动态生效
 * @param {() => boolean} [options.enabled] 运行时开关（auto 下不放行任何拦截），默认恒开
 * @returns {(exec: any) => string | undefined} 返回拒绝理由；undefined 表示放行
 *   （**不能返回空串**：Host 的 checkGuards 只看 `!== undefined` 就判拒绝，
 *    空串会变成「拒绝但没理由」，错误消息空白。）
 */
export function createGovConfirmGuard({ mappedRoleFor, humanRoles = ['human'], hasRoleSystem, forbidSelfSign = false, enabled } = {}) {
  return function govConfirmGuard(exec) {
    if (typeof enabled === 'function' && enabled() === false) return undefined
    const forbid = typeof forbidSelfSign === 'function' ? forbidSelfSign() : forbidSelfSign
    const name = String(exec?.name ?? '')
    const isRetrofitSign = name === 'coderef_retrofit_sign'
    // 三个入口都要卡，否则新加的签字工具就是一道侧门：
    // gov_confirm 与 retrofit_sign 做的事和 gov_transition→Confirmed 同义，只卡其中一个等于没卡。
    if (name !== 'coderef_gov_transition' && name !== 'coderef_gov_confirm' && !isRetrofitSign) return undefined

    // 没有角色体系时，按策略决定 fail-open 还是 fail-closed。
    //
    // 默认（review）fail-open：默认配置（~/.dsh/cordis.patch.yml 里没有 roles 映射）下
    // 「谁是人都判不出来」。若这时按 fail-closed 处理，**连人也会被拒**，
    // 治理工具彻底没法用——那比「AI 能自签」更糟。
    // 这与项目既有原则一致：withMappedRole 的注释就是「未配置映射：保持既有宿主行为不变」。
    //
    // strict 下反过来 fail-closed：这条策略的全部意义就是「不许 AI 自签」，
    // 判不出谁是人时放行，等于它承诺的事没做到。所以此时**明确拒绝并告诉人怎么修**，
    // 而不是悄悄降级成一个听起来很严、实际不拦的闸。
    const roleSystemOn = typeof hasRoleSystem === 'function' && hasRoleSystem() === true
    if (!roleSystemOn) {
      if (!forbid) return undefined
      return [
        '治理确认当前是 strict 模式（不许 AI 代签），但没有配置角色映射，判不出谁是「人」。',
        `被拦下的动作：${isRetrofitSign ? '给专项改造签字' : '改治理状态'}。`,
        '怎么修：在 profile 的 cordis.patch.yml 里给本会话配置 roles 映射（至少一个 human 角色），',
        '或者把 confirm 改成 review（要人点头但不强求角色体系）或 auto（不用人点头）。',
      ].join('\n')
    }

    const args = exec?.arguments ?? exec?.args ?? {}
    const role = typeof mappedRoleFor === 'function' ? String(mappedRoleFor(exec) ?? '') : ''
    const isHuman = humanRoles.includes(role)

    // coderef_gov_confirm：专用签字工具。
    // 它只改一件事（Detected → Confirmed），但**同样必须是人**——
    // 否则它就是绕开 gov_transition 那道闸的侧门，只卡一个等于没卡。
    // preview 不改任何东西，不必拦。
    if (name === 'coderef_gov_confirm') {
      if (String(args.mode ?? 'preview') !== 'sign') return undefined
      if (isHuman) return undefined
      return denied('确认一条治理发现')
    }

    // coderef_retrofit_sign：专项改造的「签字」。mode=sign 才是签字（preview 只看）。
    // 与 gov_confirm 同类：同一句「人看过、认可这一步」，AI 不能代签。
    if (isRetrofitSign) {
      if (String(args.mode ?? 'preview') !== 'sign') return undefined
      if (isHuman) return undefined
      return denied('给专项改造签字（确认当前这一步）')
    }

    const action = String(args.action ?? 'transition')

    // 豁免 = 判定误报，必须人签字。
    // 注意顺序：先判角色再判动作——反过来的话连人也豁免不了（这条被测试抓到过）。
    if (action === 'reject') {
      return isHuman ? undefined : denied('豁免（判定为误报）')
    }

    // meta = 改优先级/负责人/截止/备注，属于登记信息，放行
    if (action !== 'transition') return undefined

    const toState = String(args.to_state ?? '')
    if (!HUMAN_ONLY_STATES.has(toState)) {
      // Detected 及未知状态：不是「认可」，放行
      return undefined
    }

    if (isHuman) return undefined
    return denied(toState === 'Confirmed' ? '把这条标成已确认' : '把这条判为误报')
  }

  /** 拒绝话术：说清为什么、以及该怎么办——不是冷冰冰一句「被拒绝」。 */
  function denied(what) {
    return [
      `这一步必须由你（人）决定，AI 不能代替。`,
      `被拦下的动作：${what}。`,
      `原因：这条台账的全部意义是「人看过、认可这个判断」；如果 AI 能自己签，「已确认」就等于「AI 觉得对」，台账就不作数了。`,
      `你可以自己点确认，或者先让我把这条的详情整理出来给你看。`,
    ].join('\n')
  }
}
