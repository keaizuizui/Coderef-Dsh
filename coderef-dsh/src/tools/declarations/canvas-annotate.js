/**
 * 画布标注写回（`coderef_canvas_annotate`）—— **宿主侧**工具，不进内核表。
 *
 * R8 的三个动作：
 *   propose：从最近一次画布产物（`.coderef/canvas/boards.json`）提一份草案，
 *            只提 `tech_roles`（板 + 目标模块），业务流留空；
 *   ask    ：把草案交给**确认门**问一次人（交付物 + 三选一），把人的答复记成
 *            一条绑定草案指纹的 stage；这是确认 id 的唯一来源；
 *   apply  ：把**人确认过**的草案写进 `.coderef/target_arch.json`。
 *
 * 三条刻意的边界：
 *   1. 草案永远落在 `.coderef/canvas/.proposals/`，且 `savedBy:'ai'`；
 *   2. apply **只收 `confirmation_id`**：确认人（answeredBy）与「已批准」都从确认门
 *      记录读，不从模型参数读。以前三个字段全由调用方给，
 *      `answeredBy === confirmedBy && approved === true` 于是能被同一次调用自满足，
 *      等于 AI 自签 `savedBy:'human'`；现在 confirmation_id 还是绑定了草案内容
 *      指纹的 stage（`canvas-annotate:<指纹>`），旧草案的确认不能替新草案开门；
 *   3. 只写 `tech_roles` / `business_flows`，其它顶层键原样保留；合并结果必须过
 *      target_arch_schema 同名字段校验，不合法就不落盘。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { applyProposal, buildProposal, confirmationStageFor, loadProposal, writeProposal } from '../../canvas/annotate.js'
import { sessionKey } from '../../guards/deny.js'
import { withReportOutput, toReport } from './host-tool-output.js'

const BOARD_JSON_SEGMENTS = ['.coderef', 'canvas', 'boards.json']

/** 前台等人答复的上限，与确认门默认值一致：超时算未确认，不算通过。 */
const ASK_TIMEOUT_MS = 120_000

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.confirmation] 确认门（`skill/confirmation.js`）；缺失时 apply 一律拒绝
 * @returns {any} 工具定义
 */
export function createCanvasAnnotateTool({ projectRoot, confirmation = null }) {
  const rootOf = () => {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof root === 'string' ? root : ''
  }

  const definition = {
    name: 'coderef_canvas_annotate',
    description: [
      '把「未标注」推进成「标注」：先 propose 出草案（只提角色与目标模块，业务流留空），',
      '再用 ask 把草案交给确认门问人，人确认后拿同一个 stage 做 apply 写进 .coderef/target_arch.json。',
      '草案落在 .coderef/canvas/.proposals/，AI 不得自确认：apply 只收 confirmation_id，',
      '确认人（answeredBy）与批准状态都从确认门记录读，模型填的 confirmed_by / approved 一概不采信。',
      'confirmation_id 是绑定了草案内容指纹的 stage（canvas-annotate:<指纹>）：草案一变，旧确认自动失效。',
      '只写 tech_roles / business_flows；业务动作名、判断条件、结论仍要人来写，工具不代笔。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['propose', 'apply', 'ask'],
          description: 'propose=出草案（不改 target_arch）；ask=把草案交给确认门问人（确认 id 的唯一来源）；apply=把已确认的草案写回。',
        },
        path: {
          type: 'string',
          description: '项目目录（省略则用项目根）。',
        },
        proposal_path: {
          type: 'string',
          description: 'apply 时要写回的草案文件路径（propose 会返回；必须落在 .coderef/canvas/.proposals/ 内）。',
        },
        confirmation_id: {
          type: 'string',
          description: 'apply 时的确认门 stage（由 propose 给出：canvas-annotate:<草案指纹>）。确认人与批准状态从这条记录读，不能由模型代填；旧草案的 stage 不能用于新草案。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    /**
     * @param {{ action?: string, path?: string, proposal_path?: string, confirmation_id?: string }} args
     * @param {any} [exec] 宿主执行上下文；会话只从这里取
     * @returns {Promise<any>}
     */
    async execute(args = {}, exec = undefined) {
      const action = String(args.action ?? '')
      const root = nonEmpty(args.path) ? resolve(rootOf() || '.', args.path) : rootOf()
      if (!nonEmpty(root)) return toReport({ ok: false, reason: '项目根缺失：不知道该读/写哪个项目的目标架构' })

      if (action === 'propose') {
        const boardPath = join(root, ...BOARD_JSON_SEGMENTS)
        if (!existsSync(boardPath)) {
          return toReport({
            ok: false,
            reason: `还没有画布产物（${boardPath} 不存在）：先调 coderef_canvas_board 画一次，再根据它提草案`,
          })
        }
        let model
        try {
          model = JSON.parse(readFileSync(boardPath, 'utf8'))
        } catch (error) {
          return toReport({ ok: false, reason: `画布数据读不了：${String(error?.message ?? error)}` })
        }
        const proposal = buildProposal({ model, projectRoot: root })
        if (proposal.tech_roles.length === 0) {
          return toReport({ ok: false, reason: '画布里没有任何带模块的板：提不出角色草案（先补 target_modules 或先画一次带模块的画布）' })
        }
        const written = writeProposal({ projectRoot: root, proposal })
        if (!written.ok) return toReport({ ok: false, reason: written.reason })
        const stage = confirmationStageFor(proposal)
        return toReport({
          ok: true,
          summary: [
            `草案已生成（savedBy=ai，未生效）：${written.path}`,
            `角色 ${proposal.tech_roles.length} 个 · 覆盖模块 ${proposal.tech_roles.reduce((n, role) => n + role.target_modules.length, 0)} 个`,
            `没有标注的模块 ${proposal.basis.unannotated ?? 0} 个，仍在「未标注」板里计数。`,
            '业务流（business_flows）留空：业务动作名、判断条件、结论需要人写，工具不代笔。',
            `确认 stage：${stage}`,
            `下一步：把「${written.path}」给人看，确认后用 action=ask（proposal_path=这份草案）过一次确认门；`,
            `拿到确认后，用 action=apply + confirmation_id=${stage} 写回。`,
            `这个 stage 绑定了草案指纹 ${written.fingerprint}：草案内容一变，旧确认自动失效。`,
          ].join('\n'),
        })
      }

      if (action === 'ask') {
        if (confirmation === null || typeof confirmation?.request !== 'function') {
          return toReport({
            ok: false,
            reason: '确认门没有接上（缺 request）：本进程无法向人提问，也就拿不到可追溯的确认。',
          })
        }
        if (!nonEmpty(args.proposal_path)) {
          return toReport({ ok: false, reason: '缺少 proposal_path：ask 要问的是某一具体草案，不能用目录或空值代替。' })
        }
        const loaded = loadProposal({ projectRoot: root, proposalPath: args.proposal_path })
        if (!loaded.ok) return toReport({ ok: false, reason: loaded.reason })

        // 人可能直接改了原草案文件：文件名里的指纹只代表**生成那一刻**的内容。
        // 按当前内容再落一份规范命名的副本，让确认的路径与指纹一致；原文件不动。
        const canonical = writeProposal({ projectRoot: root, proposal: loaded.draft })
        const deliverable = canonical.ok ? canonical.path : resolve(args.proposal_path)
        const session = sessionKey(exec)
        let record
        try {
          record = await confirmation.request({
            sessionId: session,
            stage: loaded.stage,
            title: '画布标注写回',
            summary: `草案 ${loaded.fingerprint}：角色 ${loaded.draft.tech_roles.length} 个，业务流 ${loaded.draft.business_flows.length} 条；apply 后写回 .coderef/target_arch.json。`,
            deliverablePaths: [deliverable],
            // 传当前执行体里的 agent：askTimed 只接受本会话的活实例。
            ...(exec?.agent !== undefined ? { agent: exec.agent } : {}),
            timeoutMs: ASK_TIMEOUT_MS,
          })
        } catch (error) {
          return toReport({
            ok: false,
            reason: `确认门提问失败：${String(error?.message ?? error)}。没有人的答复，不能继续 apply。`,
          })
        }
        if (record?.confirmed === true && nonEmpty(record.answeredBy)) {
          return toReport({
            ok: true,
            summary: [
              '确认门已记录人的确认（来源：userQuestions.askTimed）。',
              `confirmation_id：${loaded.stage}`,
              `确认人：${record.answeredBy}`,
              `草案：${deliverable}`,
              ...(deliverable !== resolve(args.proposal_path)
                ? [`（原文件 ${resolve(args.proposal_path)} 的内容已变；按当前指纹另存了上面这份副本，原文件未改）`]
                : []),
              `下一步：action=apply，proposal_path 与 confirmation_id 都传上面这两个值。`,
            ].join('\n'),
          })
        }
        const reason = nonEmpty(record?.reason) ? record.reason : '确认门没有给出可用的确认记录'
        return toReport({
          ok: false,
          reason: [
            `确认门未确认（state=${String(record?.state ?? 'unknown')}）：${reason}`,
            '  依据：跳过、超时、无从提问都不等于确认；没有 confirmed + answeredBy 就不能 apply。',
            '  出路：先把草案给人看，等人在对话里答复「确认继续」后重跑 action=ask。',
          ].join('\n'),
        })
      }

      if (action === 'apply') {
        // 只收 confirmation_id。confirmed_by / confirmation_approved 曾经也是参数，
        // 于是调用方可以同时自填「确认人」和「已批准」，让 applyProposal 的一致性
        // 检查变成自证——这里把两个凭据都改由确认门记录提供。
        const confirmationId = nonEmpty(args.confirmation_id) ? args.confirmation_id.trim() : ''
        if (confirmationId.length === 0) {
          return toReport({
            ok: false,
            reason: [
              '缺少 confirmation_id：写回必须指向一条真实发生过的确认门记录。',
              '  apply 只收 confirmation_id（propose 给出的 canvas-annotate:<草案指纹>）；',
              '  确认人（answeredBy）与「已批准」都从这条记录读，模型自填 confirmed_by / confirmation_approved 不算数。',
              '  出路：先让人对这份草案答复一次确认门，再把那条记录的 stage 传进来。',
            ].join('\n'),
          })
        }
        if (confirmation === null || typeof confirmation?.requireConfirmed !== 'function') {
          return toReport({
            ok: false,
            reason: '确认门没有接上：本进程无法验证人工确认，拒绝把草案写成 savedBy=human。',
          })
        }

        // 确认 stage 必须绑在这份草案的内容指纹上。只按常量 stage 记账时，
        // 旧草案的确认会替新草案开门；这里先读出草案算 stage，再要求传入的
        // confirmation_id 与它一字不差。
        const loaded = loadProposal({
          projectRoot: root,
          proposalPath: nonEmpty(args.proposal_path) ? args.proposal_path : undefined,
        })
        if (!loaded.ok) return toReport({ ok: false, reason: loaded.reason })
        const expectedStage = loaded.stage
        if (confirmationId !== expectedStage) {
          return toReport({
            ok: false,
            reason: [
              `confirmation_id「${confirmationId}」与这份草案的确认 stage「${expectedStage}」不一致。`,
              '  依据：stage 绑定了草案内容指纹；草案一变，旧确认不能用于新草案。',
              `  出路：重新请人对「${args.proposal_path}」这份草案过门，并用 propose 给出的 stage。`,
            ].join('\n'),
          })
        }

        // requireConfirmed 返回拒绝理由或 undefined；它只认「已确认」，
        // 跳过/调整/超时/从未问过都不算。
        const refusal = confirmation.requireConfirmed(exec, expectedStage)
        if (typeof refusal === 'string' && refusal.length > 0) {
          return toReport({ ok: false, reason: refusal })
        }

        // 人侧来源只从确认门取，且必须落在本次调用所属会话上。
        const sources = typeof confirmation.answeredBySources === 'function'
          ? confirmation.answeredBySources(sessionKey(exec))
          : []
        const humans = Array.isArray(sources) ? sources.filter(item => nonEmpty(item)).map(item => item.trim()) : []
        if (humans.length === 0) {
          return toReport({
            ok: false,
            reason: [
              `确认门记录「${confirmationId}」没有可追溯的人侧来源（answeredBy）。`,
              '  依据：写回会落下 savedBy=human；没有人的来源，这个 human 就是编的。',
              '  出路：让确认门通过 ctx.userQuestions.askTimed 记录一次人的答复后再写回。',
            ].join('\n'),
          })
        }
        if (humans.length > 1) {
          return toReport({
            ok: false,
            reason: `本会话有 ${humans.length} 个不同的人侧来源（${humans.join('、')}）：无法确定这次写回由谁确认，拒绝代签。`,
          })
        }

        const result = applyProposal({
          projectRoot: root,
          proposal: loaded.draft,
          confirmedBy: humans[0],
          // approved 是「确认门记录已确认」的结论，不是模型给的布尔值。
          confirmation: { id: confirmationId, stage: expectedStage, answeredBy: humans[0], approved: true },
        })
        if (!result.ok) return toReport({ ok: false, reason: result.reason })
        return toReport({
          ok: true,
          summary: [
            `目标架构已写回：${result.path}`,
            `tech_roles ${result.roles} 个 · business_flows ${result.flows} 条 · savedBy=human`,
            `确认人：${result.confirmedBy}（确认门记录 ${result.confirmationId}）`,
            '下次画布会读这份文件，板与业务动作名以它为准。',
          ].join('\n'),
        })
      }

      return toReport({ ok: false, reason: 'action 必须是 propose / ask / apply' })
    },
  }
  return withReportOutput(definition)
}
