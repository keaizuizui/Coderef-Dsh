/**
 * 三份人话报告的组装器。
 *
 * 为什么需要它：三份报告必须共用同一套降噪结论。
 * 技术汇报逐条核实出「哪些是误报」，架构汇报就不能再把同一批发现当成
 * 「要优先处理的高危」——两份报告对同一件事给出相反建议时，用户会去修误报。
 *
 * 这里只做编排：分类 → 把降噪结论喂给架构报告 → 三份 Markdown 合并。
 * 每份报告自己负责渲染，本模块不重复它们的判断逻辑。
 */
import { classifyFindings, renderTechReport } from './tech-plain.js'
import { renderArchReport } from './arch-plain.js'
import { renderFlowReport } from './flow-plain.js'

/**
 * 把 Markdown 粗转成可独立打开的 HTML（不引依赖，够看即可）。
 * 只支持报告里实际用到的语法：标题、表格、列表、引用、粗体、段落。
 * @param {string} markdown
 * @returns {string}
 */
function markdownToHtml(markdown) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const inline = s => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>')

  const out = []
  const lines = String(markdown).split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // 表格：连续的 | 行
    if (/^\|/.test(line)) {
      const rows = []
      while (i < lines.length && /^\|/.test(lines[i])) {
        const cells = lines[i].split('|').slice(1, -1).map(c => c.trim())
        if (!cells.every(c => /^:?-+:?$/.test(c))) rows.push(cells)
        i += 1
      }
      if (rows.length > 0) {
        out.push('<table><thead><tr>' + rows[0].map(c => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>')
        for (const row of rows.slice(1)) {
          out.push('<tr>' + row.map(c => `<td>${inline(c)}</td>`).join('') + '</tr>')
        }
        out.push('</tbody></table>')
      }
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) {
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`)
      i += 1
      continue
    }
    if (/^>\s?/.test(line)) {
      const quote = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      out.push(`<blockquote>${inline(quote.join(' '))}</blockquote>`)
      continue
    }
    if (/^[-*]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^[-*]\s+/, ''))
        i += 1
      }
      out.push('<ul>' + items.map(t => `<li>${inline(t)}</li>`).join('') + '</ul>')
      continue
    }
    if (line.trim() === '') {
      i += 1
      continue
    }
    // 分割线：--- / *** / ___（否则会原样显示成三条杠）
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      out.push('<hr>')
      i += 1
      continue
    }
    out.push(`<p>${inline(line)}</p>`)
    i += 1
  }
  return out.join('\n')
}

/**
 * 从 Markdown 里摘掉一个 `## <标题前缀>` 小节（到下一个 `## ` 或文末为止）。
 *
 * 为什么需要：架构汇报和技术汇报各自独立渲染时都要有「如果只做一件事」
 * （单独看哪一份都完整）；但合到同一页后，同名小标题会出现两次，读者以为
 * 是两份重复内容。装配时只保留技术汇报里的那一份（它带具体问题与动作），
 * 把架构汇报里的同名小节摘掉——单独渲染架构汇报时它仍然保留。
 *
 * @param {string} markdown
 * @param {string} titlePrefix
 * @returns {string}
 */
function stripSection(markdown, titlePrefix) {
  const lines = String(markdown ?? '').split('\n')
  const out = []
  let skipping = false
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      const title = line.replace(/^##\s+/, '').trim()
      skipping = title.startsWith(titlePrefix)
    }
    if (!skipping) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 组装三份人话报告。
 *
 * @param {object} input
 * @param {Record<string, unknown>} [input.health] `coderef_interpret(action=health)` 的返回体
 * @param {Array<Record<string, unknown>>} [input.findings] 审计发现（带 severity/kind/title）
 * @param {Array<Record<string, unknown>>|Record<string, Record<string, unknown>>} [input.dimensions] 评分卡分项
 * @param {Record<string, unknown>} [input.chains] 各流程 status（probe/retrofit/asset/governance/resident）
 * @param {Record<string, unknown>} [input.meta] `{ project, scannedFiles, scanTs }`
 * @param {boolean} [input.askHuman] confirm 策略：false（auto）时报告不写「需要你拍板」
 * @param {any} [input.fpMatcher] 项目误报登记表（fp-store 的 matcher）；不传则只用种子
 * @param {string} [input.fpStoreError] 误报登记读取失败的原因；非空时报告头明说没有过滤
 * @returns {{ markdown: string, html: string, noise: {total:number, ignoreCount:number, realHigh:number} }}
 */
export function assemblePlainReports({
  health = {},
  findings = [],
  dimensions = [],
  chains = {},
  meta = {},
  askHuman = true,
  fpMatcher = null,
  fpStoreError = '',
} = {}) {
  const safeMeta = meta && typeof meta === 'object' ? meta : {}

  // 降噪结论只算一次，喂给架构报告——这是三份报告不矛盾的关键。
  const { stats, mustDecide } = classifyFindings(Array.isArray(findings) ? findings : [], fpMatcher)
  const realHigh = mustDecide.filter(f => {
    const sev = String(f?.severity ?? '').toLowerCase()
    return sev === 'critical' || sev === 'blocker' || sev === 'high'
  }).length

  const tech = renderTechReport(findings, { ...safeMeta, fpStoreError }, askHuman, fpMatcher)
  const archRaw = renderArchReport(health, dimensions, {
    ...safeMeta,
    noise: { verifiedHigh: realHigh, filtered: stats.ignoreCount, askHuman },
  })
  // 重复小标题只保留一处：「如果只做一件事」保留技术汇报里带具体动作的那份；
  // auto 下「我按判定要处理的」也只在技术汇报出现（架构汇报那段只是指向技术汇报）。
  // askHuman 下两份「需要你拍板的（N 条）」都要保留：数量口径要两边对照（见 audit-count-consistency）。
  let arch = stripSection(archRaw, '如果只做一件事')
  if (!askHuman) arch = stripSection(arch, '我按判定要处理的')
  const flow = renderFlowReport(chains, safeMeta)

  const markdown = [
    '# 项目人话报告',
    '',
    `> 这份报告由三部分组成：项目长什么样（架构）、发现了什么（技术）、流程跑到哪了（调度）。`,
    `> 全部结论来自确定性检查；已核实的误报在技术汇报里单列，不混进「要你处理」的清单。`,
    '',
    '---',
    '',
    arch.trim(),
    '',
    '---',
    '',
    tech.trim(),
    '',
    '---',
    '',
    flow.trim(),
    '',
  ].join('\n')

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>项目人话报告</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 32px 20px 64px; background: #F7F6F2; color: #2C2C2A;
         font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
         font-size: 15px; line-height: 1.75; }
  main { max-width: 880px; margin: 0 auto; background: #FFFFFF; border: 1px solid #E4E2DA;
         border-radius: 14px; padding: 32px 36px 40px; }
  h1 { font-size: 24px; font-weight: 600; margin: 0 0 16px; }
  h2 { font-size: 19px; font-weight: 600; margin: 32px 0 12px; padding-bottom: 8px;
       border-bottom: 1px solid #EDEBE3; }
  h3 { font-size: 16px; font-weight: 600; margin: 24px 0 8px; }
  blockquote { margin: 0 0 20px; padding: 12px 16px; background: #F1EFE8;
               border-left: 3px solid #B4B2A9; border-radius: 0 8px 8px 0; color: #5F5E5A; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0 20px; font-size: 14px; }
  th { text-align: left; background: #F1EFE8; font-weight: 600; padding: 10px 12px;
       border-bottom: 1px solid #E4E2DA; }
  td { padding: 10px 12px; border-bottom: 1px solid #F0EEE7; vertical-align: top; }
  ul { margin: 8px 0 18px; padding-left: 22px; }
  li { margin: 6px 0; }
  strong { font-weight: 600; color: #1F1F1D; }
  code { background: #F1EFE8; padding: 1px 5px; border-radius: 4px; font-size: 13px; }
  hr { border: 0; border-top: 1px solid #E4E2DA; margin: 36px 0; }
  p { margin: 10px 0; }
</style>
</head>
<body>
<main>
${markdownToHtml(markdown)}
</main>
</body>
</html>
`

  return {
    markdown,
    html,
    noise: { total: stats.total, ignoreCount: stats.ignoreCount, realHigh },
  }
}
