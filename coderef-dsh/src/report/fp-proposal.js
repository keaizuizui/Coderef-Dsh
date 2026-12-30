/**
 * 误报**提议**队列：模型在未获登记授权（或想登记宽口径）时的提议箱。
 *
 * 为什么保留单独一层：误报最终是用户的判定（「这处判据在本项目不成立」），
 * 不是模型的推断。AI 只有在用户明确授权（user_authorization）后才能通过
 * `coderef_whitelist(action=add)` 登记**具体位置**（occurrence）的误报——写的是
 * fp-store，source='agent-authorized'，授权原文/操作者/会话一并落盘可审计；
 * 没有授权的推断只能进这里，**无过滤效力**，转正必须人跑 promote。
 *
 *   `.coderef/dsh/fp-proposals.jsonl`（运行时产物，不进版本控制）
 *   { kind:'proposal', id, ts, rule_id, fingerprint?, reason, evidence, confidence, proposed_by }
 *   { kind:'promotion', id, ts, proposal_id, entry_id, by }   ← 人转正后追加的回执
 *
 * `fp-store` 只读 `false-positives.json`，从不读这个文件。
 * 人用 `node scripts/fp-entry.mjs promote <提议id>` 转正后，条目才进 fp-store。
 *
 * 本模块刻意不注册成工具：提议箱本身不构成过滤效力，也不构成写入口。
 * 要提议的调用方（常驻层/脚本）只能走这个库。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { dirname } from 'node:path'

import { FP_FINGERPRINT_RE, fpProposalsPath } from './fp-store.js'

/** 提议的两种记录类型。 */
export const FP_RECORD_KINDS = Object.freeze(['proposal', 'promotion'])

/**
 * 追加一条提议。字段不合法直接拒绝，不写半截。
 *
 * @param {object} options
 * @param {string} options.root 项目根
 * @param {any} [options.fs] 可注入（测试用）
 * @param {{ rule_id?: unknown, fingerprint?: unknown, reason?: unknown, evidence?: unknown,
 *           confidence?: unknown, proposed_by?: unknown }} options.proposal
 * @param {number} [options.now]
 * @returns {{ ok: boolean, id?: string, path?: string, reason?: string }}
 */
export function appendFpProposal({ root, fs, proposal, now } = {}) {
  const base = typeof root === 'string' ? root.trim() : ''
  if (base.length === 0) return { ok: false, reason: '没有项目根，无法写入提议' }
  const io = fs && typeof fs === 'object' ? fs : null
  const ruleId = text(proposal?.rule_id).toUpperCase()
  if (ruleId.length === 0) return { ok: false, reason: '提议缺少 rule_id' }
  const reason = text(proposal?.reason)
  if (reason.length === 0) return { ok: false, reason: '提议缺少 reason（为什么怀疑是误报）' }
  const evidence = text(proposal?.evidence)
  if (evidence.length === 0) return { ok: false, reason: '提议缺少 evidence（拿什么证明）' }
  const fingerprint = text(proposal?.fingerprint).toLowerCase()
  if (fingerprint.length > 0 && !FP_FINGERPRINT_RE.test(fingerprint)) {
    return { ok: false, reason: 'fingerprint 必须是 16 位十六进制（或留空）' }
  }
  const confidence = Number(proposal?.confidence)
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { ok: false, reason: 'confidence 必须是 0~1 的数字' }
  }

  const at = Number.isFinite(now) ? now : Date.now()
  const record = {
    kind: 'proposal',
    id: `fpp-${stamp(at)}-${randomSuffix()}`,
    ts: new Date(at).toISOString(),
    rule_id: ruleId,
    ...(fingerprint.length > 0 ? { fingerprint } : {}),
    reason,
    evidence,
    confidence,
    proposed_by: text(proposal?.proposed_by) || 'agent',
  }
  const path = fpProposalsPath(base)
  try {
    const fsImpl = io ?? requireFs()
    mkdirSyncImpl(fsImpl, dirname(path))
    appendFileSyncImpl(fsImpl, path, `${JSON.stringify(record)}\n`)
  } catch (error) {
    return { ok: false, reason: `提议写入失败：${String(error?.message ?? error)}` }
  }
  return { ok: true, id: record.id, path }
}

/**
 * 追加一条转正回执（只由人跑的 `fp-entry.mjs promote` 调用）。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {any} [options.fs]
 * @param {string} options.proposalId
 * @param {string} options.entryId
 * @param {string} [options.by]
 * @param {number} [options.now]
 * @returns {{ ok: boolean, reason?: string }}
 */
export function appendPromotion({ root, fs, proposalId, entryId, by, now } = {}) {
  const base = text(root)
  if (base.length === 0) return { ok: false, reason: '没有项目根，无法写入转正回执' }
  if (text(proposalId).length === 0) return { ok: false, reason: '缺少提议 id' }
  if (text(entryId).length === 0) return { ok: false, reason: '缺少条目 id' }
  const at = Number.isFinite(now) ? now : Date.now()
  const path = fpProposalsPath(base)
  try {
    const fsImpl = fs && typeof fs === 'object' ? fs : requireFs()
    mkdirSyncImpl(fsImpl, dirname(path))
    appendFileSyncImpl(fsImpl, path, `${JSON.stringify({
      kind: 'promotion',
      id: `fpm-${stamp(at)}-${randomSuffix()}`,
      ts: new Date(at).toISOString(),
      proposal_id: text(proposalId),
      entry_id: text(entryId),
      by: text(by) || 'human',
    })}\n`)
  } catch (error) {
    return { ok: false, reason: `转正回执写入失败：${String(error?.message ?? error)}` }
  }
  return { ok: true }
}

/**
 * 读取提议箱。文件不存在 = 还没有提议（空）；读失败/整份不可解析要明说。
 *
 * @param {{ root?: string, fs?: any }} [options]
 * @returns {{ ok: boolean, path: string, proposals: any[], promotions: any[], pending: any[], badLines: number, error?: string }}
 */
export function readFpProposals({ root, fs } = {}) {
  const base = text(root)
  const path = base.length > 0 ? fpProposalsPath(base) : ''
  const empty = { ok: true, path, proposals: [], promotions: [], pending: [], badLines: 0 }
  if (base.length === 0) return { ...empty, ok: false, error: '没有项目根，无法读取提议' }
  const io = fs && typeof fs === 'object' ? fs : null
  let payload
  try {
    payload = io !== null ? io.readFileSync(path, 'utf8') : readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return empty
    return { ...empty, ok: false, error: `提议箱读取失败：${String(error?.message ?? error)}` }
  }
  if (typeof payload !== 'string') payload = String(payload ?? '')

  const proposals = []
  const promotions = []
  let badLines = 0
  const lines = payload.split('\n')
  for (const line of lines) {
    if (line.trim().length === 0) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      // 撕裂的最后一行不能吞掉它前面完整的记录，但必须计数。
      badLines += 1
      continue
    }
    if (record?.kind === 'proposal') proposals.push(record)
    else if (record?.kind === 'promotion') promotions.push(record)
    else badLines += 1
  }
  const promoted = new Set(promotions.map(record => text(record.proposal_id)))
  const pending = proposals.filter(record => !promoted.has(text(record.id)))
  return { ok: true, path, proposals, promotions, pending, badLines }
}

function requireFs() {
  // 延迟取 node:fs，保持注入路径与默认路径同一套调用。
  return nodeFs
}

function mkdirSyncImpl(io, dir) {
  if (typeof io?.mkdirSync === 'function') io.mkdirSync(dir, { recursive: true })
  else mkdirSync(dir, { recursive: true })
}

function appendFileSyncImpl(io, file, data) {
  if (typeof io?.appendFileSync === 'function') io.appendFileSync(file, data, 'utf8')
  else appendFileSync(file, data, 'utf8')
}

function stamp(ms) {
  return new Date(ms).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
}

function randomSuffix() {
  return Math.random().toString(16).slice(2, 8).padEnd(6, '0')
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}
