/**
 * 人话报告的下钻行（纯函数）。
 *
 * 只回答「有没有高危」和「当次结论去哪儿取」，**不写件数、标题、文件名、路径**。
 *
 * 为什么不能写件数：这一行的高危来自落盘产物经 tech-plain 降噪后的 mustDecide
 * （最多 3 条），而 `coderef_audit` 的 HIGH 来自内核当次扫描的原始分级。
 * 两者不是同一把尺子：
 *   - 降噪口径不同：一个剔除已核实误报，一个不剔除；
 *   - 上限不同：这里最多列 3 条，所以「3 条」既可能是 3 也可能是 30；
 *   - 时间不同：产物是上次审计，`coderef_audit` 可能是本次重扫。
 * 第二轮真模型 E2E 里就出现过「注入列 3 条、模型读成 2 条、报告 HIGH 3」的错位。
 * 口径无法保证一致时，写一个数字只会制造第二种「事实」——所以不写，
 * 想知道几件、是哪几件，回工具取当次结果。
 *
 * 保留 `报告高危：` 前缀：UI 侧栏靠它把这张卡的下钻入口接起来。
 *
 * @param {{
 *   available?: boolean,
 *   high?: number | null,
 *   top?: Array<{ title?: string, file?: string, severity?: string }>,
 * } | null | undefined} status report-probe.status() 的形状
 * @returns {string} 一行注入文本；没有可说的就返回空串
 */
export function renderReportDetail(status) {
  const st = status !== null && typeof status === 'object' ? status : {}
  if (st.available !== true) return ''

  const items = Array.isArray(st.top) ? st.top : []
  if (items.length === 0) {
    // 原始计数有高危、降噪后一条不剩：这本身就是结论，要说出来。
    // 但同样不写件数——那个数是未降噪的原始值，和工具报告的 HIGH 对不齐。
    const rawHigh = Number(st.high ?? 0)
    return Number.isFinite(rawHigh) && rawHigh > 0
      ? '报告高危：有高危记录，但逐条核实后都是误报或建议项，要当次结论请用 coderef_audit'
      : ''
  }
  return '报告高危：有高危，详情用 coderef_audit'
}
