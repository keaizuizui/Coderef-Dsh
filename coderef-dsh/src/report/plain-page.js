/**
 * 人话报告页的生成器：把 `assemblePlainReports` 真的接上。
 *
 * 为什么需要它（这是盘点抓到的第 4 号半成品）：
 * `assemble.js` 写得挺完整，但**全库 0 处调用、0 个测试**——
 * 侧栏「打开完整报告」指向的 `index.html` 是一次性手跑出来的产物。
 * 用户以为看到的是最新结论，其实是几天前的。这比没有更危险：
 * 他按旧结论做判断，而系统每轮都在给他新数字。
 *
 * 四条设计（每一条都对应一次踩过的坑）：
 *
 * 1. **同样的输入产出同样的字节**。页面正文只是数据的函数，
 *    不许把 `new Date()` 这种墙钟时间写进去——那样每轮都生成一份
 *    「内容一样、字节不同」的文件，既看不出新在哪，也没法比对/校验。
 *    「这份页面多新」交给文件 mtime 回答（见 `describePlainReport`）。
 *
 * 2. **数据没变就不碰文件**。指纹写进页面自己（`<!-- coderef-plain-report:key -->`），
 *    所以跨进程也认得出「这份页面就是当前数据生成的」，不必靠内存里的 lastKey。
 *    内存指纹只用来省一次读盘。
 *
 * 3. **写不出来不许留半截**。先写 `.tmp` 再 rename；两个文件都写成功才 rename，
 *    且 `index.html`（侧栏链接的目标）最后就位——任何一步失败，用户看到的仍是上一版完整页面。
 *
 * 4. **写不出来要说出来**，不能让侧栏继续指着一个不存在的文件。
 *    `htmlPath` 只在文件真的存在时才对外给（见 report-probe）。
 */
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'

import { assemblePlainReports } from './assemble.js'
import { attachClaimEvidence } from './claim-evidence.js'
import { createFpMatcher } from './fp-store.js'

/** 报告页相对于项目根的位置（侧栏要指它，所以路径是契约）。 */
export const PLAIN_REPORT_REL = join('.coderef', 'report', 'plain')
/** 页面模板版本：改了页头/结构就升一号，让旧页面被识别为「与当前模板不符」而重写。 */
const PAGE_VERSION = 2
/** 指纹标记：写在 html 里，跨进程可读——判断「这份页面是不是当前数据生成的」。 */
const KEY_RE = /<!--\s*coderef-plain-report:([0-9a-f]{1,64})\s*-->/
/** 页面比数据「老」多久算过期。1 秒容差吸收文件系统时间戳精度（见 describePlainReport）。 */
const STALE_TOLERANCE_MS = 1000
/**
 * 渲染层认识的五个维度 id（含 `findings→audit`、`documentation→docs` 别名）。
 * 只放行这些 id：未知 id 本来也会被渲染层丢掉，传下去只会变成噪音。
 */
const SCORECARD_DIM_IDS = new Set([
  'structure', 'alignment', 'audit', 'findings', 'governance', 'docs', 'documentation',
])

/**
 * 从内核落盘的记分卡读取「五个方面」分项。
 *
 * 为什么不用审计 findings 归并：findings 的 `category` 是**规则分类**
 * （cicd / config / deps / security / tool_misuse …），不是架构维度；
 * 它没有 `dimension` 字段，也没有任何可靠的 category→五方面映射。
 * 硬按类别凑分数，就是把审计规则当成架构结论——编出来的，宁可不写。
 * 为什么不用 health.tally：高危/中危/低危是审计分级，更不是五个方面。
 *
 * `.coderef/scorecard.json` 则是内核确定性聚合的旁路产物：每个维度自带
 * score / status / reason，正是渲染层要的现成数据源。这里只读、不生成，
 * 读不到就返回空数组，让页面照旧如实说「没拿到」。
 *
 * @param {any} io 文件读写口（测试可注入）
 * @param {string} base 项目根
 * @param {any} status report-probe 的状态（用于判断记分卡是否比本轮检查旧）
 * @returns {Array<Record<string, unknown>>}
 */
function scorecardDimensions(io, base, status, criteriaDigestNow = null) {
  if (typeof io.readFileSync !== 'function') return []
  let card
  try {
    card = JSON.parse(io.readFileSync(join(base, '.coderef', 'scorecard.json'), 'utf8'))
  } catch {
    // 文件不存在或坏 JSON：按「没拿到」处理，绝不拿别的数硬凑五个方面。
    return []
  }
  if (!card || typeof card !== 'object' || !Array.isArray(card.dimensions)) return []

  const generatedAt = String(card.generated_at ?? '')
  const scanTs = typeof status?.scanTs === 'string' ? status.scanTs : ''
  const stale = isOlderThan(generatedAt, scanTs)

  // 口径指纹比对：卡片是按当时的口径（权重/阈值/等级线）算的。口径改了以后，
  // 旧卡片里的分不再代表现行口径——标「按旧口径、需重算」，不当现行结论读。
  // 卡片没有 criteria_digest（旧版内核产出）→ 无法比较，不装作比过。
  const cardDigest = typeof card.criteria_digest === 'string' ? card.criteria_digest : ''
  const criteriaChanged = Boolean(cardDigest && criteriaDigestNow && cardDigest !== criteriaDigestNow)

  const dims = []
  for (const item of card.dimensions) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!SCORECARD_DIM_IDS.has(id)) continue
    const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null
    const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : ''
    if (criteriaChanged) {
      // 口径变了：分数保留但明确说清它按的是旧口径，需重算后再信。
      dims.push({
        id,
        score: null,
        status: 'unknown',
        reason: `记分卡按旧口径（${cardDigest.slice(0, 24)}…）算出，与当前口径不一致：口径已改，请重新生成记分卡后再读分`,
      })
      continue
    }
    if (stale) {
      // 旧分数不能冒充本轮结论：保留 id，让渲染层说清「无法判断」的原因，
      // 而不是回退成「这次没检查」——那也不符合事实。
      dims.push({
        id,
        score: null,
        status: 'unknown',
        reason: `记分卡生成于 ${generatedAt || '未知时间'}，比本轮检查 ${scanTs} 旧，请重新生成记分卡`,
      })
      continue
    }
    if (score === null || ['unknown', 'error', 'not_applicable'].includes(item.status)) {
      // 内核对证据不足的维度给 score=null + status=unknown，原样传下去；
      // 渲染层会写「证据不足」并带上原因，不会自作主张给 0 分。
      dims.push({ id, score: null, status: 'unknown', reason })
    } else {
      dims.push({ id, score, status: 'ok' })
    }
  }
  return dims
}

/** 分项可以是数组，也可以是按 id 索引的对象（渲染层两种都收）；空的不算数据。 */
function hasDimensions(value) {
  return Array.isArray(value) ? value.length > 0
    : (value !== null && typeof value === 'object' && Object.keys(value).length > 0)
}

/** 只在两边时间都能解析时才判旧；解析不了就不擅自降权（宁可少判断，不可误判）。 */
function isOlderThan(generatedAt, scanTs) {
  const a = Date.parse(generatedAt)
  // 记分卡时间带 +08:00 这类时区，审计 scanTs 却是无时区的本地时间。
  // 两边都在同一台机器上生成，所以给 scanTs 补上同一个时区再比，
  // 否则在 UTC 机器上会把「同一轮」误判成差 8 小时。
  const zone = /(?:Z|[+-]\d{2}:\d{2})$/.exec(generatedAt)?.[0] ?? ''
  let scanText = String(scanTs ?? '').replace(' ', 'T')
  if (zone && !/(?:Z|[+-]\d{2}:\d{2})$/.test(scanText)) scanText += zone
  const b = Date.parse(scanText)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return a + STALE_TOLERANCE_MS < b
}

/**
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot 当前生效的项目根（父工作区下探到子项目后应为子项目根；每次 regenerate 重新取）
 * @param {{ allFindings?: () => any[], status?: () => any, activeChild?: () => string }} options.probe report-probe 实例
 * @param {() => Record<string, unknown>} [options.chains] 各流程 status 快照
 * @param {() => { health?: any, dimensions?: any, askHuman?: boolean }} [options.archData] 架构汇报的数据来源
 * @param {{ warn?: Function, info?: Function }} [options.log]
 * @param {any} [options.fs] 可注入（测试用假 fs 验「失败不留半截」），默认 node:fs
 * @returns {{ regenerate: () => { ok: boolean, path?: string, key?: string, reason?: string, bytes?: number, skipped?: boolean } }}
 */
export function createPlainReportWriter({ projectRoot, probe, chains, archData, log, fs, criteriaDigestNow } = {}) {
  const io = fs && typeof fs === 'object' ? fs : nodeFs
  /** 当前口径指纹（可选；拿不到就不比对，不装作比过）。 */
  const digestNow = typeof criteriaDigestNow === 'function' ? criteriaDigestNow : (() => (typeof criteriaDigestNow === 'string' ? criteriaDigestNow : null))
  /** 上次生成时的指纹：纯内存优化，数据没变就不必再读一次盘。 */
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

  /**
   * 生成报告页。数据没变就跳过（返回上次结果，ok 仍为 true）。
   * @returns {{ ok: boolean, path?: string, key?: string, reason?: string, bytes?: number, skipped?: boolean }}
   */
  function regenerate() {
    // base 必须是「当前生效根」：父工作区下探到子项目 B 后由调用方传进来的就是 B。
    // 本页所有内容——meta.project、记分卡分项、误报登记、写盘位置——都只由这一个根决定。
    const base = root()
    if (base.length === 0) return (lastResult = { ok: false, reason: '项目根不可读' })

    // 自动定位到的子项目名：只用于在页面上标明「本页报告对象是哪个项目」。
    const child = childNameOf(probe)
    const status = typeof probe?.status === 'function' ? probe.status() : {}
    if (status?.available !== true) {
      // 没有审计数据就不该生成一份「空报告」冒充结论
      return (lastResult = { ok: false, reason: String(status?.reason ?? '还没有审计数据，生成不了报告') })
    }

    const findings = typeof probe?.allFindings === 'function' ? probe.allFindings() : []
    // 架构汇报那两段（健康分、五个方面）原来一直是空的：
    // assemble 的 health 默认 {}、dimensions 默认 []，而调用方两个都没传，
    // 于是页面永远写「这次没有拿到可用的健康分」。这不是数据缺失，是没人给它数据。
    // 现在由调用方注入取数函数；拿不到就保持空，页面照旧如实说「没拿到」。
    let arch = {}
    try {
      arch = typeof archData === 'function' ? (archData() ?? {}) : {}

    } catch (error) {
      log?.warn?.(`coderef-dsh: 架构汇报取数失败：${String(error?.message ?? error)}`)
      arch = {}
    }
    // 分项数据源优先级：调用方显式给的 > 内核记分卡快照 > 没有（页面照实说证据不足）。
    // 读盘失败已被 scorecardDimensions 吞掉并降级，不能让报告页因为一个可选产物挂掉。
    const dimensions = hasDimensions(arch.dimensions)
      ? arch.dimensions
      : scorecardDimensions(io, base, status, digestNow())
    let assembled
    // 误报登记：读不出来就带着原因进报告头，绝不悄悄按「没有误报」处理。
    let fpMatcher = null
    let fpStoreError = ''
    try {
      fpMatcher = createFpMatcher({ root: base, fs: io })
    } catch (error) {
      fpStoreError = String(error?.message ?? error)
      log?.warn?.(`coderef-dsh: 误报登记不可用，报告未应用误报过滤：${fpStoreError}`)
    }
    try {
      assembled = assemblePlainReports({
        // 结论—证据成对（6.6.36）：报告生成时按当前生效根给每条 finding 配证据指针
        // （文件指纹 + 新鲜度），渲染器只读不算；没有可定位文件的标「未定位，只作线索」。
        findings: attachClaimEvidence(base, findings),
        // confirm 策略：auto 下报告不写「需要你拍板」，改说「我按判定处理」。
        // 这一句必须传进去，否则报告页会一边说「不用你管」一边说「等你拍板」。
        askHuman: arch.askHuman !== false,
        fpMatcher,
        fpStoreError,
        // 只在真有内容时传：空对象会让「五个方面」渲染成五行「证据不足」，
        // 那比不传更像结论，反而误导。
        ...(arch.health && Object.keys(arch.health).length > 0 ? { health: arch.health } : {}),
        // dimensions：优先用调用方直接给的分项（扩展点保持开放）；
        // 调用方没给时读内核落盘的记分卡。绝不用 tally 或 findings.category 编五方面——
        // 前者是审计分级，后者是规则分类，都不是架构维度（详见 scorecardDimensions 注释）。
        ...(hasDimensions(dimensions) ? { dimensions } : {}),
        chains: typeof chains === 'function' ? chains() : {},
        meta: {
          project: base,
          scannedFiles: status.totalFiles ?? null,
          scanTs: status.scanTs ?? '',
        },
      })
    } catch (error) {
      const reason = `组装报告时出错：${String(error?.message ?? error)}`
      log?.warn?.(`coderef-dsh: ${reason}`)
      return (lastResult = { ok: false, reason })
    }

    // 报告对象标注：父工作区自动下探到子项目时，页面必须明确写出实际报告对象是子项目，
    // 不能让读者以为这一页讲的是会话父目录。没有下探时不加，保持原有页面字节不变。
    const markdown = child.length > 0 ? withTargetNote(assembled.markdown, { base, child }) : assembled.markdown

    // 指纹只由内容算：同样的 findings/chains/meta 必然得到同一个 key。
    // 不掺时间、不掺随机数——这正是「幂等」的定义。
    // 掺 html、报告对象标注与模板版本：改了渲染或页头样式后，旧页面能被认出来重写，
    // 而不是因为 markdown 没变就永远停在旧样式上。
    const key = fingerprint(`${PAGE_VERSION}\u0000${markdown}\u0000${assembled.html}\u0000${child}`)
    const dir = join(base, PLAIN_REPORT_REL)
    const htmlPath = join(dir, 'index.html')
    const mdPath = join(dir, 'index.md')

    if (key === lastKey && lastResult.ok) {
      // 内存里记着「刚写过」，但文件可能被用户/清理脚本删了：先确认还在，
      // 否则这一轮会跳过写入，侧栏继续指着一个不存在的路径。
      if (sizeOf(io, htmlPath) > 0) return { ...lastResult, skipped: true }
    }
    // 跨进程幂等：页面里已经带着同一个指纹，说明它就是当前数据生成的。
    // 不重写的好处是 mtime 不跳——「页面多久没更新」才有意义。
    if (readKey(io, htmlPath) === key) {
      lastKey = key
      return (lastResult = { ok: true, path: htmlPath, key, bytes: sizeOf(io, htmlPath), skipped: true })
    }

    const html = withFreshness(assembled.html, { key, scanTs: status.scanTs, target: base, child })
    try {
      io.mkdirSync(dir, { recursive: true })
      // 两个文件都先写临时文件，全部写完才逐个就位（顺序见 replaceBoth 注释）。
      replaceBoth(io, [
        { path: mdPath, content: markdown },
        { path: htmlPath, content: html },
      ])
    } catch (error) {
      const reason = `写报告页失败：${String(error?.message ?? error)}`
      log?.warn?.(`coderef-dsh: ${reason}`)
      // 注意：失败时 lastKey 不变——下一轮还会再试，不会因为一次写失败就永远停更。
      return (lastResult = { ok: false, reason })
    }

    lastKey = key
    const bytes = sizeOf(io, htmlPath)
    log?.info?.(`coderef-dsh: 人话报告页已更新（${findings.length} 条发现）`)
    return (lastResult = { ok: true, path: htmlPath, key, bytes })
  }

  return { regenerate }
}

/** 内容指纹：sha1 足够（不是安全用途，是「变没变」的比对）。 */
function fingerprint(markdown) {
  return createHash('sha1').update(String(markdown ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** 读已有页面里的指纹；读不到/没有标记都算「对不上」。 */
function readKey(io, path) {
  try {
    const text = io.readFileSync(path, 'utf8')
    const match = typeof text === 'string' ? KEY_RE.exec(text) : null
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

function sizeOf(io, path) {
  try {
    const stat = io.statSync(path)
    const size = Number(stat?.size)
    return Number.isFinite(size) && size > 0 ? size : 0
  } catch {
    return 0
  }
}

/**
 * 把多个文件「一起」替换：先全部写临时文件，再逐个 rename。
 *
 * 为什么不是直接 writeFileSync：写到一半抛错（磁盘满、进程被杀）时，
 * 原文件已经被截断，用户点开就是半截页面——那正是本模块要消灭的病。
 * 为什么 rename 顺序是「非链接目标 → 链接目标」：rename 本身也可能失败，
 * 让 `index.html` 最后就位，可以保证侧栏给出的链接永远是一份完整页面。
 *
 * @param {any} io
 * @param {Array<{path: string, content: string}>} entries
 */
function replaceBoth(io, entries) {
  const stamp = `${process.pid}.${Date.now()}`
  const temps = entries.map((entry, index) => ({ tmp: `${entry.path}.${stamp}.${index}.tmp`, path: entry.path }))
  try {
    entries.forEach((entry, index) => io.writeFileSync(temps[index].tmp, entry.content, 'utf8'))
    for (const item of temps) io.renameSync(item.tmp, item.path)
  } catch (error) {
    // 半截临时文件也是垃圾，清掉；清不掉也不能让原始错误被吞。
    for (const item of temps) {
      try { io.unlinkSync(item.tmp) } catch { /* 可能压根没写出来 */ }
    }
    throw error
  }
}

/**
 * 读探针自动定位到的子项目名；探针没这个能力/读失败时返回空串。
 * @param {any} probe
 * @returns {string}
 */
function childNameOf(probe) {
  try {
    const value = typeof probe?.activeChild === 'function' ? probe.activeChild() : ''
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/**
 * 在 Markdown 导语后补一行「报告对象」：父工作区下探到子项目时，读者第一眼就知道
 * 这一页讲的是哪个项目。没有下探时根本不调用，原有字节不变。
 * @param {string} markdown
 * @param {{ base: string, child: string }} options
 * @returns {string}
 */
function withTargetNote(markdown, { base, child }) {
  const text = String(markdown ?? '')
  const note = `> 报告对象：${base}（会话工作区是父目录，已自动定位到子项目「${child}」；这份报告的所有内容只来自这一个项目）`
  const at = text.indexOf('\n---\n')
  if (at < 0) return `${note}\n\n${text}`
  return `${text.slice(0, at)}\n${note}\n${text.slice(at)}`
}

/**
 * 在页头插一行「这份数据的由来」+ 一个指纹标记；父工作区下探到子项目时
 * 再插一行「本页报告对象」，避免读者以为讲的是会话父目录。
 *
 * 为什么插在 `<body>` 后而不是改 assemble 的模板：
 * 那个模板还可能被别的调用方用，改它等于替别人做决定。
 * 这里只做「补一行字 + 一个注释」，不重排页面结构。
 *
 * 为什么这里不写「生成于 <现在>」：那会让同一个输入每次产出不同字节，
 * 幂等就没了。页面多新由文件 mtime 表达（`describePlainReport` 会据此判过期）。
 *
 * @param {string} html
 * @param {{ key: string, scanTs?: string, target?: string, child?: string }} options
 * @returns {string}
 */
function withFreshness(html, { key = '', scanTs, target = '', child = '' } = {}) {
  const text = String(html ?? '')
  const scanned = scanTs ? humanTime(scanTs) : ''
  const when = scanned
    ? `数据来自 <strong>${escapeHtml(scanned)}</strong> 那次检查`
    : '数据时间未知'
  const bar = `<div id="freshness" style="margin:0 0 20px;padding:10px 16px;border-radius:10px;`
    + `background:#F1EFE8;border:1px solid #E4E2DA;font-size:13px;color:#5F5E5A;">`
    + `这份报告：${when}；数据一更新，这一页会重写。`
    + `如果你看到的时间和侧栏显示的对不上，说明它还没刷新。</div>`
  const targetBar = child.length > 0 && target.length > 0
    ? `<div id="report-target" style="margin:0 0 20px;padding:10px 16px;border-radius:10px;`
      + `background:#EEF4FF;border:1px solid #D6E2F5;font-size:13px;color:#2F4A6D;">`
      + `本页报告对象：<strong>${escapeHtml(target)}</strong>`
      + `（会话工作区是父目录，已自动定位到子项目「${escapeHtml(child)}」；本页所有内容只来自这一个项目）</div>`
    : ''
  const bars = targetBar.length > 0 ? `${bar}\n${targetBar}` : bar
  const marker = `<!-- coderef-plain-report:${key} -->`

  // 插在 <body ...> 之后；找不到 body 就退回插在最前面（总比不标强）
  const bodyMatch = text.match(/<body[^>]*>/i)
  if (bodyMatch && typeof bodyMatch.index === 'number') {
    const cut = bodyMatch.index + bodyMatch[0].length
    return `${text.slice(0, cut)}\n${marker}\n${bars}\n${text.slice(cut)}`
  }
  return `${marker}\n${bars}\n${text}`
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
 * 报告页的现状：在不在、多新、是不是已经跟不上这轮数据。
 *
 * 为什么需要「过期」而不只是「存在」：
 * 文件在，但它可能是三天前生成的——侧栏把链接给出去时，用户会以为结论是新的。
 * 判据（明确写死，避免各说各话）：页面 mtime 早于本轮审计产物的 mtime 超过 1 秒。
 * 为什么是「比产物的 mtime」而不是「比 scan_ts」：scan_ts 是内核开始扫的时间，
 * 产物落盘会晚于它；拿页面去比 scan_ts 会把刚生成的页面误判成过期。
 * 为什么留 1 秒容差：正常顺序是「先读产物、再写页面」，两者 mtime 几乎同时，
 * 文件系统时间戳精度不够时可能出现毫秒级倒挂。
 *
 * @param {string} projectRoot
 * @param {{ dataMtimeMs?: number|null, fs?: any }} [options]
 * @returns {{ exists: boolean, path: string, size: number, mtimeMs: number, stale: boolean, reason: string }}
 */
export function describePlainReport(projectRoot, { dataMtimeMs = null, fs } = {}) {
  const io = fs && typeof fs === 'object' ? fs : nodeFs
  const path = join(String(projectRoot ?? ''), PLAIN_REPORT_REL, 'index.html')
  let stat
  try {
    stat = io.statSync(path)
  } catch {
    return { exists: false, path, size: 0, mtimeMs: 0, stale: false, reason: '报告还没生成' }
  }
  const size = Number(stat?.size)
  // 0 字节＝写了但没写成，不能当成「有报告」
  if (!Number.isFinite(size) || size <= 0) {
    return { exists: false, path, size: 0, mtimeMs: 0, stale: false, reason: '报告还没生成' }
  }
  const mtimeMs = Number(stat?.mtimeMs)
  const dataMs = Number(dataMtimeMs)
  const stale = Number.isFinite(mtimeMs) && Number.isFinite(dataMs) && dataMs > 0
    && mtimeMs + STALE_TOLERANCE_MS < dataMs
  return {
    exists: true,
    path,
    size,
    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
    stale,
    reason: stale ? '报告页比本轮数据旧，可能已过期' : '',
  }
}

/**
 * 报告页是否存在（兼容旧调用点）。
 * @param {string} projectRoot
 * @returns {boolean}
 */
export function plainReportExists(projectRoot) {
  return describePlainReport(projectRoot).exists
}
