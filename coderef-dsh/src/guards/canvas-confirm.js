/**
 * 画布标注写回的人闸（`coderef_canvas_annotate` 的 `action=apply`）。
 *
 * 为什么需要它：apply 会把 `savedBy:'human'` 写进 `.coderef/target_arch.json`——
 * 那等于替人签了「这份角色/业务流是我认可的」。确认门已经拦住了「没有确认记录
 * 就写」，这道闸再拦一层「即使有记录，也不是 AI 自己能触发的动作」，
 * 与 `gov-confirm.js` 同款：角色只来自 `options.roles` 映射，不采信自述。
 *
 * 与 gov-confirm 的差别只在管辖范围：这里只认 `action=apply`；
 * propose 只是出草案、不改任何配置，放行。
 *
 * 返回约定同一处：拒绝返回非空理由，放行返回 `undefined`（不能返回空串）。
 */

/**
 * @param {object} options
 * @param {(exec: any) => string} options.mappedRoleFor 当前调用者的角色（人/机器）
 * @param {string[]} [options.humanRoles] 算「人」的角色名
 * @param {() => boolean} [options.hasRoleSystem] 有没有配角色体系（默认没配 = 这道闸不生效）
 * @param {boolean | (() => boolean)} [options.forbidSelfSign] strict 模式：没配角色体系时拒绝而不是放行；可传函数以支持配置页动态生效
 * @param {() => boolean} [options.enabled] 运行时开关（auto 下不放行任何拦截），默认恒开
 * @returns {(exec: any) => string | undefined}
 */
export function createCanvasConfirmGuard({ mappedRoleFor, humanRoles = ['human'], hasRoleSystem, forbidSelfSign = false, enabled } = {}) {
  return function canvasConfirmGuard(exec) {
    if (typeof enabled === 'function' && enabled() === false) return undefined
    const forbid = typeof forbidSelfSign === 'function' ? forbidSelfSign() : forbidSelfSign
    if (String(exec?.name ?? '') !== 'coderef_canvas_annotate') return undefined

    const args = exec?.arguments ?? exec?.args ?? {}
    // 只有 apply 会改 target_arch；propose 只出草案。
    if (String(args.action ?? '') !== 'apply') return undefined

    const roleSystemOn = typeof hasRoleSystem === 'function' && hasRoleSystem() === true
    if (!roleSystemOn) {
      if (!forbid) return undefined
      return [
        '画布标注写回当前是 strict 模式（不许 AI 代签），但没有配置角色映射，判不出谁是「人」。',
        '被拦下的动作：把草案写进 .coderef/target_arch.json（savedBy=human）。',
        '怎么修：在 profile 的 cordis.patch.yml 里给本会话配置 roles 映射（至少一个 human 角色），',
        '或者把 confirm 改成 review（要人点头但不强求角色体系）或 auto（不用人点头）。',
      ].join('\n')
    }

    const role = typeof mappedRoleFor === 'function' ? String(mappedRoleFor(exec) ?? '') : ''
    if (humanRoles.includes(role)) return undefined

    return [
      '这一步必须由你（人）决定，AI 不能代替。',
      '被拦下的动作：把画布标注草案写回目标架构（会落 savedBy=human）。',
      '原因：这份文件写的是「我认可这些角色与业务流」；如果 AI 能自己写，savedBy=human 就不再代表有人确认过。',
      '你可以自己点确认，或者先让我把草案逐条整理出来给你看。',
    ].join('\n')
  }
}
