/**
 * 人话报告页的生成器：把 `assemblePlainReports` 真的接上。
 *
 * 为什么需要它（这是盘点抓到的第 4 号半成品）：
 * `assemble.js` 写得挺完整，但**全库 0 处调用、0 个测试**——
 * 侧栏「打开完整报告」指向的 `index.html` 是 12-04 一次性手跑出来的产物。
 * 用户以为看到的是最新结论，其实是三天前的。这比没有更危险：
 * 他按旧结论做判断，而系统每轮都在给他新数字。
 *
 * 三条设计：
 *
 * 1. **数据变了才重写**。findings 的条数 + 扫描时间戳作为指纹；
 *    没变就不碰文件，避免每轮对话都写一次磁盘。
 *
 * 2. **页面上写明「这是什么时候的结论」**。不只写扫描时间，还写生成时间。
 *    两者不一样：扫描是「数据多新」，生成是「这份报告多新」。
 *    旧产物一眼能看出来，不用去猜。
 *
 * 3. **写不出来要说出来**，不能让侧栏继续指着一个不存在的文件。
 *    `htmlPath` 只在文件真的存在时才对外给。
 */
import { existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { assemblePlainReports } from './assemble.js'

/** 报告页相对于项目根的位置（侧栏要指它，所以路径是契约）。 */
export const PLAIN_REPORT_REL = join('.coderef', 'report', 'plain')

/**
 * @param {object} options
 * @param {() => string} options.projectRoot
 * @param {{ allFindings?: () => any[], status?: () => any }} options.probe report-probe 实例
 * @param {() => Record<string, unknown>} [options.chains] 各流程 status 快照
 * @param {{ warn?: Function, info?: Function }} [options.log]
 * @returns {{ regenerate: () => { ok: boolean, path?: string, at?: string, reason?: string, bytes?: number } }}
 */
export function createPlainReportWriter({ projectRoot, probe, chains, log } = {}) {
  /** 上次生成时的指纹：只在数据变了才重写。 */
  let lastKey = ''
  /** 上次结果，供调用方复读（避免同一轮重复生成）。 */
  let lastResult = { ok: false, reason: '还没生成过' }

  function root() {
    try {
      const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
      return typeof value === 'string' ? value : ''
    } catch {
      return ''
    }
  }

  /** 指纹 = 扫描时间 + 发现条数。任何一个变了都说明数据是新的。 */
  function fingerprint(status, findings) {
    return `${String(status?.scanTs ?? '')}#${findings.length}`
  }

  /**
   * 生成报告页。数据没变就跳过（返回上次结果，ok 仍为 true）。
   * @returns {{ ok: boolean, path?: string, at?: string, reason?: string, bytes?: number, skipped?: boolean }}
   */
  function regenerate() {
    const base = root()
    if (base.length === 0) return (lastResult = { ok: false, reason: '项目根不可读' })

    const status = typeof probe?.status === 'function' ? probe.status() : {}
    if (status?.available !== true) {
      // 没有审计数据就不该生成一份「空报告」冒充结论
      return (lastResult = { ok: false, reason: String(status?.reason ?? '还没有审计数据，生成不了报告') })
    }

    const findings = typeof probe?.allFindings === 'function' ? probe.allFindings() : []
    const key = fingerprint(status, findings)
    if (key === lastKey && lastResult.ok) return { ...lastResult, skipped: true }

    const at = new Date().toISOString()
    let assembled
    try {
      assembled = assemblePlainReports({
        findings,
        chains: typeof chains === 'function' ? chains() : {},
        meta: {
          project: base,
          scannedFiles: status.totalFiles ?? null,
          scanTs: status.scanTs ?? '',
          // 生成时间与扫描时间分开写：前者是「这份报告多新」，后者是「数据多新」
          generatedAt: at,
        },
      })
    } catch (error) {
      const reason = `组装报告时出错：${String(error?.message ?? error)}`
      log?.warn?.(`coderef-dsh: ${reason}`)
      return (lastResult = { ok: false, reason })
    }

    const dir = join(base, PLAIN_REPORT_REL)
    const htmlPath = join(dir, 'index.html')
    try {
      mkdirSync(dir, { recursive: true })
      // 页面上加一行「什么时候生成的」——旧产物必须一眼能看出来
      writeFileSync(htmlPath, stampFreshness(assembled.html, at, status.scanTs), 'utf8')
      writeFileSync(join(dir, 'index.md'), assembled.markdown, 'utf8')
    } catch (error) {
      const reason = `写报告页失败：${String(error?.message ?? error)}`
      log?.warn?.(`coderef-dsh: ${reason}`)
      return (lastResult = { ok: false, reason })
    }

    lastKey = key
    let bytes = 0
    try {
      bytes = statSync(htmlPath).size
    } catch { /* 大小取不到不影响结论 */ }
    log?.info?.(`coderef-dsh: 人话报告页已更新（${findings.length} 条发现）`)
    return (lastResult = { ok: true, path: htmlPath, at, bytes })
  }

  return { regenerate }
}

/**
 * 在页头插一行新鲜度标记。
 *
 * 为什么插在 `<body>` 后而不是改 assemble 的模板：
 * 那个模板还可能被别的调用方用，改它等于替别人做决定。
 * 这里只做「补一行字」，不重排页面结构。
 *
 * @param {string} html
 * @param {string} generatedAt ISO 时间
 * @param {string} scanTs 扫描时间（原样，是内核给的本地时间字符串）
 * @returns {string}
 */
function stampFreshness(html, generatedAt, scanTs) {
  const text = String(html ?? '')
  const when = humanTime(generatedAt)
  const scanned = scanTs ? humanTime(scanTs) : '时间未知'
  const bar = `<div id="freshness" style="margin:0 0 20px;padding:10px 16px;border-radius:10px;`
    + `background:#F1EFE8;border:1px solid #E4E2DA;font-size:13px;color:#5F5E5A;">`
    + `这份报告生成于 <strong>${escapeHtml(when)}</strong>，数据来自 <strong>${escapeHtml(scanned)}</strong> 的那次检查。`
    + `如果你看到的时间和侧栏显示的对不上，说明它还没刷新。</div>`

  // 插在 <body ...> 之后；找不到 body 就退回插在最前面（总比不标强）
  const bodyMatch = text.match(/<body[^>]*>/i)
  if (bodyMatch && typeof bodyMatch.index === 'number') {
    const cut = bodyMatch.index + bodyMatch[0].length
    return `${text.slice(0, cut)}\n${bar}\n${text.slice(cut)}`
  }
  return `${bar}\n${text}`
}

/** ISO 或「YYYY-MM-DD HH:mm:ss」都转成中文可读，转不了就原样返回。 */
function humanTime(value) {
  const raw = String(value ?? '').trim()
  if (raw.length === 0) return ''
  const parsed = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'))
  if (Number.isNaN(parsed.getTime())) return raw
  const pad = n => String(n).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

/** @param {string} s */
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 报告页是否存在。
 *
 * 侧栏原来无条件拼路径（`report-probe.js:188`），文件不在也照样给出去，
 * 用户点开是空白或者旧页。这里给一个真检查。
 * @param {string} projectRoot
 * @returns {boolean}
 */
export function plainReportExists(projectRoot) {
  try {
    const path = join(String(projectRoot), PLAIN_REPORT_REL, 'index.html')
    return existsSync(path) && statSync(path).size > 0
  } catch {
    return false
  }
}
