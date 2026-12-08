/**
 * 自然语言 → 意图卡草案（阶段十四 R2，拆卡工具）。
 *
 * 唯一职责：把一段自然语言连同它引用的意图和验收判据，落盘成一张**草案卡**。
 * 卡只写进 `<projectRoot>/.coderef/dsh/tasks/.proposals/`，即草案通道；
 * 生效目录 `<projectRoot>/.coderef/dsh/tasks/` 本工具从不写。人确认后把卡
 * 从 .proposals/ 移入生效目录，是别的机制的事——本批只做草案侧。
 *
 * 三条硬约束，全部在 buildArgs 里落地、在 assert 里复核：
 *   1. 卡必须带三样：来源原文 source_text、意图引用 intent_id、验收方式 acceptance；
 *   2. 卡状态只能是 proposed——AI 不得自己确认，本工具不写 confirmed；
 *   3. 同 id 的草案已存在就拒绝，不静默覆盖。
 *
 * 和 intent-bind.js 一样，这是一次本地落盘而不是内核调用。factory 需要一个
 * backend 才能走统一的断言/渲染路径：这里的 localBackend 只把 buildArgs 的
 * 结果原样交回，绝不调用内核。真正的动作发生在 buildArgs 里。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

import { createKernelTool } from '../factory.js'

/** 卡状态唯一合法值：AI 只能提草案，不能确认。 */
export const INTENT_CARD_STATUS = 'proposed'

/** 草案通道，相对 projectRoot。人确认后从这里移入生效目录。 */
export const PROPOSALS_DIR = join('.coderef', 'dsh', 'tasks', '.proposals')
/** 生效目录，相对 projectRoot。本工具只读它来判断"同 id 是否已有卡"，不写。 */
export const EFFECTIVE_DIR = join('.coderef', 'dsh', 'tasks')

/**
 * 合法卡 id：字母/数字开头，其后只允许字母数字、`_`-`.`。
 * 关键是拒绝路径分隔符与 `..`，因为 id 直接参与文件名拼接，不能让它逃逸出
 * .proposals/ 目录，也不能覆盖生效目录里的文件。
 */
export const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 校验结果三字段里"非空的原文型字段"。 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`coderef_intent_card: ${field} 必须是非空字符串`)
  }
  return value
}

/** 校验 id：必须是字符串且匹配安全模式，否则抛错。 */
function requireId(value, field) {
  const text = requireText(value, field)
  if (!CARD_ID_PATTERN.test(text)) {
    throw new TypeError(
      `coderef_intent_card: ${field} 非法（${JSON.stringify(text)}）——只允许字母数字与 _ . -，不得含路径分隔符或 ".."`,
    )
  }
  return text
}

/**
 * 验收方式必须是可核验的判据，不能是形容词。
 * 这里只能做确定性可判的那部分：非空且至少 4 个字符，足以挡住"好/快/合理/
 * 安全"这类单薄形容词；至于判据是否真的可核验，由卡片字段说明引导人来判断。
 */
function requireAcceptance(value) {
  const text = requireText(value, '验收方式 acceptance')
  if (text.trim().length < 4) {
    throw new TypeError(
      'coderef_intent_card: 验收方式必须是可核验的判据（命令 / 退出码 / 断言 / 文件路径），不能是形容词',
    )
  }
  return text
}

/**
 * 参数映射 = 真正的落盘动作。校验不成立直接抛错（无文件落盘）；
 * 同 id 已存在则返回冲突结果，由 assertion 转成拒绝，不覆盖原卡。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildIntentCardArgs(args, ctx) {
  const rawRoot = ctx?.projectRoot
  const root = typeof rawRoot === 'function' ? rawRoot() : rawRoot
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('coderef_intent_card: 缺少 projectRoot（草案必须落在项目内）')
  }

  // 三样必备 + 卡 id，缺一即抛错，绝不落盘。
  const id = requireId(args?.id, 'id')
  const intentId = requireId(args?.intent_id, 'intent_id')
  const sourceText = requireText(args?.source_text, '来源原文 source_text')
  const acceptance = requireAcceptance(args?.acceptance)

  const proposalsDir = join(root, PROPOSALS_DIR)
  const file = join(proposalsDir, `${id}.json`)

  // 草案不覆盖已有卡：同 id 已存在就拒绝，原卡内容保持不动。
  if (existsSync(file)) {
    return {
      ok: false,
      conflict: true,
      reason: `草案卡 ${id} 已存在（${file}），不覆盖`,
      file,
    }
  }

  // status 由本工具写死为 proposed：忽略模型可能拼出的任何 status / confirmed
  // 字段（additionalProperties:false 在 schema 层挡，这里在落盘层再挡一次）。
  const card = {
    id,
    intent_id: intentId,
    source_text: sourceText,
    acceptance,
    status: INTENT_CARD_STATUS,
  }
  mkdirSync(proposalsDir, { recursive: true })
  writeFileSync(file, `${JSON.stringify(card, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  return { ok: true, card, file, created: true }
}

/**
 * 内容断言：复核"草案三要素 + proposed 状态 + 只落在 .proposals/"。
 * 冲突结果按拒绝处理——这正是"同 id 不覆盖"在工具面的体现。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertIntentCardResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '落盘未返回结果对象，无法确认草案是否成立' }
  }
  if (result.ok === false && result.conflict === true) {
    return { ok: false, reason: `${result.reason ?? '同 id 草案已存在'}；已有卡未被覆盖` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: `草案未成立：${String(result.reason ?? 'buildArgs 未返回 ok:true')}` }
  }

  const card = result.card
  if (card === null || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, reason: '落盘报告成功但缺少卡片记录' }
  }
  if (card.status !== INTENT_CARD_STATUS) {
    return { ok: false, reason: `卡状态只能是 proposed（收到 ${JSON.stringify(card.status)}）；AI 不得自己确认` }
  }
  for (const [field, label] of [
    ['source_text', '来源原文'],
    ['intent_id', '意图引用'],
    ['acceptance', '验收方式'],
  ]) {
    if (typeof card[field] !== 'string' || card[field].trim().length === 0) {
      return { ok: false, reason: `卡片缺少${label}（${field}）` }
    }
  }
  if (typeof result.file !== 'string' || !result.file.split(/[\\/]/).includes('.proposals')) {
    return { ok: false, reason: `卡路径不在 .proposals/ 草案通道内（${String(result.file)}）` }
  }

  return {
    ok: true,
    summary: `意图卡草案 ${card.id} → ${result.file}（status=${INTENT_CARD_STATUS}，待人确认）`,
  }
}

/**
 * 渲染给人话 + 卡路径。不展开大段来源原文（原文已随卡落盘）。
 * @param {any} result
 * @returns {string}
 */
export function renderIntentCardResult(result) {
  if (result?.ok !== true) {
    return [
      `意图卡草案未写入（${String(result?.reason ?? '未知原因')}）。`,
      '已有草案未被覆盖；如确需改这张卡，请先由人处理旧卡。',
    ].join('\n')
  }
  const card = result.card ?? {}
  return [
    `意图卡草案已写入：${String(result.file ?? '?')}`,
    `卡 id：${String(card.id ?? '?')}｜意图引用：${String(card.intent_id ?? '?')}｜状态：${String(card.status ?? '?')}`,
    `验收方式：${String(card.acceptance ?? '')}`,
    '来源原文已随卡落盘（此处不展开）。这只是草案，不会生效；AI 不得自行确认，须由人确认后移出 .proposals/。',
  ].join('\n')
}

/**
 * @param {object} [options]
 * @param {string | (() => string)} [options.projectRoot]
 * @param {number} [options.timeoutMs]
 */
export function intentCardToolSpec({ projectRoot, timeoutMs = 120_000 } = {}) {
  // 本地落盘走 factory 的统一断言/渲染路径；backend 只回传 buildArgs 结果，
  // 不代表任何内核调用。
  const localBackend = {
    async call(_name, mapped) {
      return mapped
    },
  }
  return {
    name: 'coderef_intent_card',
    description: [
      '用户说「把这段需求/反馈整理成意图卡」「先记一张草案，等我确认」「把这句话转成可验收的任务卡」时调用本工具。',
      '把一段自然语言整理成一张意图卡草案：必须带来源原文、意图引用 intent_id、可核验的验收方式 acceptance。',
      '卡只写入 .coderef/dsh/tasks/.proposals/ 草案通道，status 固定为 proposed——这不是生效，不会约束任何行为。',
      'AI 不得自行确认任务；确认门由人批准、由别的机制把卡移出 .proposals/，本工具不写 confirmed。',
      '同 id 的草案已存在时拒绝，不覆盖已有卡。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '草案卡 id，用作文件名；只允许字母数字与 _ . -，不得含路径分隔符或 ".."。',
        },
        intent_id: {
          type: 'string',
          description: '意图引用 id，指向一个人已指定的意图（如 L1-0002）。同样只允许安全字符。',
        },
        source_text: {
          type: 'string',
          description: '来源原文：用户/宿主给出的自然语言原话，逐字保留，不得改写或摘要。',
        },
        acceptance: {
          type: 'string',
          description: '验收方式：可核验的判据（命令 / 退出码 / 断言 / 文件路径等），不是"好/快/合理"之类形容词。',
        },
      },
      required: ['id', 'intent_id', 'source_text', 'acceptance'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_intent_card',
    timeoutMs,
    ctx: { backend: localBackend, projectRoot },
    buildArgs: buildIntentCardArgs,
    assert: assertIntentCardResult,
    render: result => [{ type: 'text', text: renderIntentCardResult(result) }],
  }
}

/** @param {object} [options] */
export function createIntentCardToolDefinition(options) {
  return createKernelTool(intentCardToolSpec(options)).definition
}
