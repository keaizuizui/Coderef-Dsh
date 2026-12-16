/**
 * 画布标注写回（`coderef_canvas_annotate`）—— **宿主侧**工具，不进内核表。
 *
 * R8 的两个动作：
 *   propose：从最近一次画布产物（`.coderef/canvas/boards.json`）提一份草案，
 *            只提 `tech_roles`（板 + 目标模块），业务流留空；
 *   apply  ：把**人确认过**的草案写进 `.coderef/target_arch.json`。
 *
 * 三条刻意的边界：
 *   1. 草案永远落在 `.coderef/canvas/.proposals/`，且 `savedBy:'ai'`；
 *   2. apply 必须带 `confirmedBy` + 确认门记录（id / answeredBy 一致 / approved），
 *      缺一项就整份拒绝——AI 不得自确认；
 *   3. 只写 `tech_roles` / `business_flows`，其它顶层键原样保留；合并结果必须过
 *      target_arch_schema 同名字段校验，不合法就不落盘。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { applyProposal, buildProposal, writeProposal } from '../../canvas/annotate.js'
import { withReportOutput, toReport } from './host-tool-output.js'

const BOARD_JSON_SEGMENTS = ['.coderef', 'canvas', 'boards.json']

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @returns {any} 工具定义
 */
export function createCanvasAnnotateTool({ projectRoot }) {
  const rootOf = () => {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof root === 'string' ? root : ''
  }

  const definition = {
    name: 'coderef_canvas_annotate',
    description: [
      '把「未标注」推进成「标注」：先 propose 出草案（只提角色与目标模块，业务流留空），',
      '等人确认后再 apply 写进 .coderef/target_arch.json。',
      '草案落在 .coderef/canvas/.proposals/，AI 不得自确认：apply 必须带 confirmedBy 和确认门记录',
      '（confirmation_id / answered_by 一致 / approved=true），否则整份拒绝。',
      '只写 tech_roles / business_flows；业务动作名、判断条件、结论仍要人来写，工具不代笔。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['propose', 'apply'],
          description: 'propose=出草案（不改 target_arch）；apply=把已确认的草案写回。',
        },
        path: {
          type: 'string',
          description: '项目目录（省略则用项目根）。',
        },
        proposal_path: {
          type: 'string',
          description: 'apply 时要写回的草案文件路径（propose 会返回；必须落在 .coderef/canvas/.proposals/ 内）。',
        },
        confirmed_by: {
          type: 'string',
          description: 'apply 时的确认人（人，不是模型）。AI 不能代填，也不能自确认。',
        },
        confirmation_id: {
          type: 'string',
          description: 'apply 时的确认门记录 id（由确认门产生，可追溯）。',
        },
        confirmation_approved: {
          type: 'boolean',
          description: 'apply 时确认门是否批准；必须为 true 才会写回。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    /**
     * @param {{ action?: string, path?: string, proposal_path?: string, confirmed_by?: string,
     *           confirmation_id?: string, confirmation_approved?: boolean }} args
     * @returns {Promise<any>}
     */
    async execute(args = {}) {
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
        return toReport({
          ok: true,
          summary: [
            `草案已生成（savedBy=ai，未生效）：${written.path}`,
            `角色 ${proposal.tech_roles.length} 个 · 覆盖模块 ${proposal.tech_roles.reduce((n, role) => n + role.target_modules.length, 0)} 个`,
            `没有标注的模块 ${proposal.basis.unannotated ?? 0} 个，仍在「未标注」板里计数。`,
            '业务流（business_flows）留空：业务动作名、判断条件、结论需要人写，工具不代笔。',
            `下一步：把「${written.path}」给人看，确认后用 action=apply + confirmed_by + confirmation_id 写回。`,
          ].join('\n'),
        })
      }

      if (action === 'apply') {
        const result = applyProposal({
          projectRoot: root,
          proposalPath: nonEmpty(args.proposal_path) ? args.proposal_path : undefined,
          confirmedBy: nonEmpty(args.confirmed_by) ? args.confirmed_by.trim() : '',
          confirmation: {
            id: nonEmpty(args.confirmation_id) ? args.confirmation_id.trim() : '',
            answeredBy: nonEmpty(args.confirmed_by) ? args.confirmed_by.trim() : '',
            approved: args.confirmation_approved === true,
          },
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

      return toReport({ ok: false, reason: 'action 必须是 propose / apply' })
    },
  }
  return withReportOutput(definition)
}
