import { withReportOutput, toReport } from './host-tool-output.js'
import { checkHumanConfirmProof } from '../../skill/human-confirm-proof.js'
/**
 * 治理的「签字」工具：`coderef_gov_confirm`（**宿主侧**工具，不进内核表）。
 *
 * 为什么需要它（盘点抓到的头号半成品）：
 * 侧栏每轮说「有 2 件事等你拿主意」，但治理这边**既没有工具也没有按钮**——
 * 用户照做不了。专项改造那一侧已经补了签字工具，治理这侧不补，
 * 同一句话一半能办一半办不了，用户会以为系统时好时坏。
 *
 * 与 `coderef_gov_transition` 的分工：
 *   - transition 是「能改任何状态」的全权工具，给模型用；
 *   - 这个工具只做一件事——**把一条发现标成「人看过了、认可」**，
 *     且必须带签字人名。两者都会过 `gov-confirm` 那道角色闸，
 *     所以不存在「绕开闸的侧门」。
 *
 * 三条刻意的设计（与 retrofit-sign 同口径，不另创一套）：
 *   1. 先看后签：preview 把要签的那几条原文列出来；不填名字不许签。
 *   2. 一次只签一条：批量确认等于「没看就全认了」，那就回到了 AI 说了算。
 *   3. 判不出来就说不确定：内核没回答、条数对不上、id 不存在，都如实报，不猜。
 */

/** 预览最多列几条（多了用户也不会看，还会把工具结果撑爆）。 */
const MAX_PREVIEW = 8

/**
 * 把内核的治理项压成「人话一行」。
 * @param {any} issue
 * @returns {string}
 */
function describeIssue(issue) {
  const id = String(issue?.id ?? issue?.issue_id ?? '').trim()
  const title = String(issue?.title ?? issue?.name ?? '（没有标题）').trim()
  const severity = String(issue?.severity ?? '').trim()
  // 严重度的三种说法都归一到人话，不把 high/critical 直接给用户看
  const weight = /critical|blocker|high/i.test(severity) ? '要紧' : /medium|low/i.test(severity) ? '不急' : ''
  const where = String(issue?.file ?? issue?.path ?? '').split(/[\\/]/).pop() ?? ''
  const bits = [`${id}｜${title}`]
  if (weight) bits.push(weight)
  if (where) bits.push(`在 ${where}`)
  return bits.join(' · ')
}

/**
 * @param {object} options
 * @param {{ call: Function }} options.backend 内核桥
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @param {any} [options.confirmation] 确认门（用来校验签字人是否真的回答过这道门）
 * @returns {any} 工具定义
 */
export function buildGovConfirmTool({ backend, projectRoot, timeoutMs = 120_000, confirmation } = {}) {
  const def = {
    name: 'coderef_gov_confirm',
    description: [
      '确认一条治理发现（把「待你确认」变成「人看过了、认可这个判断」）。',
      '这是治理这边唯一能「点头」的入口：侧栏说「有 2 件事等你拿主意」，就是等你调它。',
      'mode=preview 先列出待确认的几条；mode=sign 才真的签，且必须给 confirmedBy（你自己的人名）。',
      '一次只签一条——批量确认等于没看就全认了。想豁免（判定误报）请用 coderef_gov_transition。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['preview', 'sign'],
          description: 'preview=看有哪些待确认（默认）；sign=真的签下去。',
        },
        issue_id: {
          type: 'string',
          description: '要签的那条治理项 id（preview 会列出来）。mode=sign 时必填。',
        },
        confirmedBy: {
          type: 'string',
          description: '签字人（你自己的人名）。mode=sign 时必填，AI 不能代填。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    /**
     * @param {{ mode?: string, issue_id?: string, confirmedBy?: string }} args
     * @returns {Promise<any>}
     */
    async execute(args = {}, exec = undefined) {
      const mode = String(args.mode ?? 'preview')
      const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
      if (typeof backend?.call !== 'function') {
        return { ok: false, reason: '内核不可用，现在读不到也签不了治理项' }
      }

      // ── 先取当前待确认的清单 ──
      let listed
      try {
        listed = await backend.call('coderef_gov_issues', { project_path: root, view: 'open' }, { timeoutMs })
      } catch (error) {
        return { ok: false, reason: `查治理项失败：${String(error?.message ?? error)}` }
      }
      if (listed?.ok !== true) {
        const why = typeof listed?.error === 'string' && listed.error.length > 0 ? listed.error : '内核没有明确回答'
        return { ok: false, reason: `查治理项失败：${why}` }
      }
      const issues = Array.isArray(listed.issues) ? listed.issues : []

      // 还没建档（全零）时不能说「没有要确认的」——那是两件事
      const counts = listed.status_counts ?? {}
      const total = Object.values(counts).reduce((sum, n) => sum + (Number.isFinite(n) ? Number(n) : 0), 0)
      if (total === 0) {
        return {
          ok: false,
          reason: '这项目还没建过治理档案，所以没有可确认的东西。先用 coderef_gov_start 建一次档。',
        }
      }

      const pending = issues.filter(issue => {
        const status = String(issue?.status ?? '')
        return status === '' || status === 'Detected'
      })
      const rows = pending.slice(0, MAX_PREVIEW).map(describeIssue)

      if (pending.length === 0) {
        return {
          ok: true,
          pending: 0,
          summary: `现在没有待确认的（库里共 ${total} 项，都已处理或在别的状态上）。`,
        }
      }

      if (mode !== 'sign') {
        return {
          ok: true,
          pending: pending.length,
          rows,
          summary: [
            `有 ${pending.length} 条等你确认：`,
            ...rows.map(row => `  ${row}`),
            '告诉我你要确认哪一条，再加上你的称呼；我不会替你填确认人。',
          ].join('\n'),
        }
      }

      // ── 真的签 ──
      const issueId = String(args.issue_id ?? '').trim()
      const confirmedBy = String(args.confirmedBy ?? '').trim()
      if (issueId.length === 0) {
        return { ok: false, reason: '要签哪一条？请给 issue_id（preview 里能看到）。', rows }
      }
      if (confirmedBy.length === 0) {
        return {
          ok: false,
          reason: '缺少确认人：这一步要由人确认，请写出你的称呼；AI 不能替你签。',
          issue_id: issueId,
        }
      }
      // 人门凭证：名字必须真的回答过这道确认门（确认门记录里的 answeredBy），
      // 否则模型自己编一个名字就能把字签了。没有确认门就拒，不靠角色配置兜底。
      if (confirmation !== undefined && confirmation !== null) {
        const sessionId = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : ''
        const proof = checkHumanConfirmProof({ confirmation, sessionId, confirmedBy })
        if (!proof.ok) {
          return { ok: false, reason: proof.reason, issue_id: issueId }
        }
      }
      // 只能签清单里真的存在的那条：防止拼错 id 签到一个看不见的项上
      const known = pending.some(issue => String(issue?.id ?? issue?.issue_id ?? '').trim() === issueId)
      if (!known) {
        return {
          ok: false,
          reason: `待确认清单里没有 ${issueId}。可能已经签过了，或者 id 写错了。`,
          rows,
        }
      }

      let moved
      try {
        moved = await backend.call('coderef_gov_transition', {
          project_path: root,
          issue_id: issueId,
          action: 'transition',
          to_state: 'Confirmed',
          actor: confirmedBy,
        }, { timeoutMs })
      } catch (error) {
        return { ok: false, reason: `签 ${issueId} 失败：${String(error?.message ?? error)}` }
      }
      if (moved?.ok !== true) {
        const why = typeof moved?.message === 'string' && moved.message.length > 0
          ? moved.message
          : (typeof moved?.error === 'string' ? moved.error : '内核拒绝了这次流转但没说明原因')
        return { ok: false, reason: `签 ${issueId} 失败：${why}` }
      }

      const left = pending.length - 1
      return {
        ok: true,
        issue_id: issueId,
        confirmedBy,
        confirmed_state: String(moved?.issue?.status ?? 'Confirmed'),
        summary: left > 0
          ? `已签 ${issueId}（${confirmedBy}）。还剩 ${left} 条等你确认。`
          : `已签 ${issueId}（${confirmedBy}）。这是最后一条，治理这边清空了。`,
      }
    },
  }
  // 内部 execute 返回结构化结论；这里统一转成 Host 要的 { report }。
  // 不做这一步的话，模型收到的是空字符串（render 读 value.report 得到 undefined）。
  const rawExecute = def.execute
  def.execute = async (args = {}) => toReport(await rawExecute(args))
  return withReportOutput(def)
}
