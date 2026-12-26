import { withReportOutput, toReport } from './host-tool-output.js'
import { checkHumanConfirmProof } from '../../skill/human-confirm-proof.js'
/**
 * 专项改造的「签字」工具：`coderef_retrofit_sign`（**宿主侧**工具，不进内核表）。
 *
 * 命名刻意不叫 `*ToolSpec`：契约矩阵把 `*ToolSpec` 一律视为「模型面声明」，
 * 要求必须出现在 src/tools/registry.js 的 KERNEL_TOOL_SPECS 里。这个工具不走内核
 * （签字是本地的人做的动作，不该混进「模型能调」的内核工具表），所以用一个
 * 不同的名字，让它被正确识别为「辅助模块」而不是「漏登记的声明」。
 *
 *
 * 为什么需要它：系统每轮都在说「2 件事等你拿主意」「等你点头」，
 * 但**既没有工具也没有按钮能让人签这个字**——用户看到提示，照做不了。
 * 这不是缺功能，是缺一条闭环：话说得对，但路断了。
 *
 * 三条刻意的设计：
 *
 * 1. **AI 不能代签**。`confirmedBy` 必须是调用方显式给出的人名，
 *    且必须非空。AI 编一个名字塞进去是能骗过校验的——所以真正的防线
 *    不在这个工具里，而在 `gov-confirm` 那道角色闸（有角色体系时 AI 会被拦）。
 *    这里只保证「不填名字一律拒」。
 *
 * 2. **只签一步，不连签**。一次调用最多推进一个阶段。连签等于让人
 *    在没有逐个看的情况下批量认可，那就回到了「AI 说了算」。
 *
 * 3. **签之前必须看得到内容**。工具返回会把这次要签的内容原文带回来，
 *    让人在确认的同一件事里看到「我签的是什么」，而不是先签后看。
 *
 * 注意它**不注册成内核工具**：签字是本地的、人做的动作，
 * 不该走内核那条「模型能调」的路。这里只做成宿主侧工具定义。
 */

/** 最多回显多少字的待签内容（避免把整份清单塞进工具结果）。 */
const MAX_PREVIEW = 400

/**
 * @param {object} options
 * @param {any} options.retrofitChain createRetrofitChain 的返回
 * @param {{ load?: Function, save?: Function }} [options.journal] 落盘适配器
 * @param {any} [options.confirmation] 确认门（校验签字人是否真的回答过这道门）
 * @returns {any} 工具定义
 */
export function buildRetrofitSignTool({ retrofitChain, journal, confirmation } = {}) {
  const def = {
    name: 'coderef_retrofit_sign',
    description: [
      '确认（或查看）专项改造当前待签的那一步。',
      '这是「初衷 vs 实际」这条链上唯一能推进的操作：系统说「等你点头」，就是等你调它。',
      '调用前会先把要签的内容原文返回给你看；confirmedBy 必须是你自己（人）的名字，AI 不能代填。',
      '一次只推进一个阶段——不连签。想撤销请直接改 .coderef/retrofit/journal.json。',
      '只想看有哪些待签、不想签，用 mode=preview。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['preview', 'sign'],
          description: 'preview=只看要签什么（默认）；sign=真的签下去。',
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
     * @param {{ mode?: string, confirmedBy?: string }} args
     * @returns {any}
     */
    async execute(args = {}, exec = undefined) {
      const mode = String(args.mode ?? 'preview')
      const state = retrofitChain?.status?.('') ?? null
      const draft = typeof signingDraftOf(retrofitChain) === 'function'
        ? signingDraftOf(retrofitChain)(state)
        : null

      // 没有待签的：如实说「没有」，不要编一条出来让人签
      if (draft === null) {
        return {
          ok: false,
          reason: state?.complete === true
            ? '这条链已经走完了，没有待签的步骤'
            : '现在没有待签的内容（可能还没开始，或这一轮没有需要你拿主意的事）',
          summary: renderStateText(state),
        }
      }

      const preview = makePreview(draft)
      if (mode !== 'sign') {
        return {
          ok: true,
          stage: draft.stage,
          preview,
          summary: `下一步等你签：「${preview.title}」\n${preview.body}`,
        }
      }

      const confirmedBy = String(args.confirmedBy ?? '').trim()
      if (confirmedBy.length === 0) {
        return {
          ok: false,
          reason: '缺少确认人：这一步要由人确认，请写出你的称呼；AI 不能替你签。',
          stage: draft.stage,
          preview,
        }
      }

      // 人门凭证：名字必须真的回答过这道确认门（确认门记录里的 answeredBy），
      // 否则模型自己编一个名字就能把字签了。
      if (confirmation !== undefined && confirmation !== null) {
        const sessionId = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : ''
        const proof = checkHumanConfirmProof({ confirmation, sessionId, confirmedBy })
        if (!proof.ok) {
          return { ok: false, reason: proof.reason, stage: draft.stage, preview }
        }
      }

      // 真的签：把名字塞进证据，交给阶段机
      const evidence = { ...(draft.evidence ?? {}), confirmedBy }
      let result
      try {
        result = retrofitChain.record(draft.stage, evidence, '')
      } catch (error) {
        return { ok: false, reason: `签字失败：${String(error?.message ?? error)}`, stage: draft.stage }
      }

      if (result?.ok !== true) {
        return {
          ok: false,
          reason: String(result?.reason ?? '阶段机拒绝了这次签字'),
          stage: draft.stage,
          preview,
        }
      }

      // 签完立刻落盘：不然进程一重启，这一签就丢了（这正是原来 0/4 的成因之一）
      try {
        journal?.save?.('', retrofitChain.status(''))
      } catch {
        // 落盘失败不影响这次签字已经生效，下一次刷新会再写一遍
      }

      const after = retrofitChain.status?.('') ?? null
      return {
        ok: true,
        stage: draft.stage,
        confirmedBy,
        summary: `已签：${draft.stage}（${confirmedBy}）。${renderStateText(after)}`,
      }
    },
  }
  // 内部 execute 返回结构化结论；这里统一转成 Host 要的 { report }。
  // 不做这一步的话，模型收到的是空字符串（render 读 value.report 得到 undefined）。
  const rawExecute = def.execute
  def.execute = async (args = {}) => toReport(await rawExecute(args))
  return withReportOutput(def)
}

/** 从 retrofitChain 上拿 signingDraft——它可能在导出里，也可能挂在实例上。 */
function signingDraftOf(chain) {
  if (typeof chain?.signingDraft === 'function') return chain.signingDraft
  return null
}

/**
 * 把待签内容压成「一个标题 + 一小段正文」。
 *
 * 两种真实形态都要认：
 *   - 一般阶段：evidence.what / note
 *   - derive 阶段：evidence.findings[]，每条是 { aspect, verdict, why }
 * 只认前一种的话，derive 那一步预览会是空白——用户看到「等你签」却什么都看不到，
 * 等于又回到了「话说得对、路是断的」。
 */
function makePreview(draft) {
  const evidence = draft?.evidence ?? {}
  const clip = (text, max) => {
    const chars = Array.from(text)
    return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
  }

  // derive：按三类判断汇总，先说「几件不该这样、几件做了一半、几件对」
  const findings = Array.isArray(evidence.findings) ? evidence.findings : []
  if (findings.length > 0) {
    const tally = { 'should-not': 0, partial: 0, should: 0 }
    for (const item of findings) {
      const verdict = String(item?.verdict ?? '')
      if (verdict in tally) tally[verdict] += 1
    }
    const parts = []
    if (tally['should-not'] > 0) parts.push(`${tally['should-not']} 件这项目不该这样`)
    if (tally.partial > 0) parts.push(`${tally.partial} 件做了一半`)
    if (tally.should > 0) parts.push(`${tally.should} 件这样是对的`)
    const head = findings[0]
    return {
      title: parts.length > 0 ? parts.join('、') : `有 ${findings.length} 条发现`,
      body: `${clip(String(head?.aspect ?? ''), MAX_PREVIEW / 2)}\n${clip(String(head?.why ?? ''), MAX_PREVIEW / 2)}`,
    }
  }

  const title = String(evidence.what ?? evidence.sentence ?? draft?.stage ?? '这一步').trim()
  const body = String(evidence.note ?? evidence.why ?? '').trim()
  return {
    title: clip(title, MAX_PREVIEW / 2),
    body: body.length > 0 ? clip(body, MAX_PREVIEW / 2) : '（这一步没有附说明）',
  }
}

/** 当前进度的人话说法——与 renderRetrofit 同口径，不另创一套。 */
function renderStateText(state) {
  if (state === null || typeof state !== 'object') return '状态读不到'
  const total = Number(state.stepsTotal ?? 4) || 4
  const done = Number(state.stepsCompleted ?? 0) || 0
  if (state.complete === true) return `已经走完（${total} 步）`
  if (done <= 0) return '还没开始'
  return `走到第 ${done} 步（共 ${total} 步），还有 ${total - done} 步`
}
