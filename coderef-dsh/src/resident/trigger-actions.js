/**
 * 触发动作：把一张触发卡翻译成一次内核调用。
 *
 * 这里只做「叫内核做这件事，并如实报告结果」，不做判定、不编结论：
 *   - audit      → coderef_audit（同步，跑完 11 个检测器并落盘）
 *   - governance → coderef_gov_issues（读 open 视图，有几件在途就报几件）
 *   - dream      → coderef_dream（job 默认 false_memory_check：确定性复核，不烧模型）
 *   - recover    → coderef_operation_memory（找回环境事实）
 *
 * 每个动作完成后顺带发出对应的事件（audit.finished / governance.pending /
 * dream.finished / recover.finished），这样外部消费者看到的因果链是完整的：
 * 触发进来 → 动作执行 → 事实出去。
 *
 * 失败一律抛错，由 trigger-watch 记成 trigger.failed 并把卡片移进 failed/。
 * 不把「内核说 SKIP」当失败（没配 LLM Key 是配置事实，不是错误），
 * 也不把「空结果」当成功结论。
 */
import { randomUUID } from 'node:crypto'

import { unpackSpill } from '../tools/declarations/spill.js'

/** 单次动作的内核超时。审计最重，其余都是本地读。 */
export const ACTION_TIMEOUTS = Object.freeze({
  audit: 600_000,
  governance: 30_000,
  dream: 300_000,
  recover: 60_000,
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {object} options
 * @param {any} options.backend 内核桥
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {(type: string, payload?: any, meta?: any) => any} [options.emit]
 * @param {() => number} [options.now]
 * @param {() => string} [options.newRunId] 审计 run_id 生成（测试注入）
 * @returns {(task: { id: string, action: string, params: any, correlation_id?: string }) => Promise<any>}
 */
export function createTriggerActions({ backend, projectRoot, log, emit, now = () => Date.now(), newRunId = () => randomUUID() } = {}) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => String(projectRoot ?? '')
  const say = typeof emit === 'function' ? emit : () => {}

  /**
   * @param {string} tool
   * @param {any} args
   * @param {number} timeoutMs
   * @returns {Promise<any>}
   */
  async function call(tool, args, timeoutMs) {
    if (backend === null || typeof backend?.call !== 'function') {
      throw new Error('内核不可用：没有后端，触发无法执行')
    }
    if (backend.available !== true && typeof backend.start === 'function') {
      const started = await backend.start()
      if (started !== true) throw new Error(`内核启动失败：${backend.error || '未知原因'}`)
    }
    const raw = await backend.call(tool, args, { timeoutMs })
    const read = unpackSpill(raw)
    if (read.kind === 'unreadable') {
      throw new Error(`内核结果已落盘但读不回：${read.path}（这不是「没有结果」）`)
    }
    return read.value
  }

  /** @param {any} body @returns {{ findings: number, high: number }} */
  function auditCounts(body) {
    const summary = isObject(body?.summary) ? body.summary : {}
    const findings = Number(summary.findings ?? summary.total ?? body?.findings)
    const high = Number(summary.high ?? body?.high)
    return {
      findings: Number.isFinite(findings) && findings > 0 ? Math.trunc(findings) : 0,
      high: Number.isFinite(high) && high > 0 ? Math.trunc(high) : 0,
    }
  }

  return async function run({ id, action, params = {}, correlation_id } = {}) {
    const started = now()
    // 与触发卡同一条关联链：外部拿 trigger_id 就能把这一串事件取回来。
    const correlation = typeof correlation_id === 'string' && correlation_id.length > 0
      ? correlation_id
      : String(id ?? '')
    const meta = { correlation_id: correlation, trigger_id: String(id ?? '') }
    if (action === 'audit') {
      const body = await call('coderef_audit', {
        project_path: root(),
        strategy: typeof params.strategy === 'string' && params.strategy.length > 0 ? params.strategy : 'auto',
        // 同步跑：触发卡要的是「跑完了」这件事，后台 task_id 会立刻返回、
        // 让 trigger.done 变成「已提交」而不是「已完成」。
        background: false,
      }, Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : ACTION_TIMEOUTS.audit)
      if (isObject(body) && (body.status === 'error' || typeof body.error === 'string')) {
        throw new Error(`审计失败：${String(body.error ?? body.status)}`)
      }
      if (isObject(body) && body.status === 'blocked') {
        throw new Error(`审计被内核闸门拦下：${String(body.blocked_by ?? body.reason ?? '未知原因')}`)
      }
      const counts = auditCounts(body)
      const runId = String(newRunId())
      const summary = {
        ok: true,
        source: 'trigger',
        run_id: runId,
        findings: counts.findings,
        high: counts.high,
        scanTs: String(body?.evidence?.scan_ts ?? body?.scan_ts ?? ''),
        reportPath: String(body?.report_path ?? body?.file_path ?? ''),
        durationMs: now() - started,
      }
      say('audit.finished', summary, { ...meta, run_id: runId })
      log?.info?.(`coderef-dsh: 触发审计完成（${counts.findings} 条发现，high ${counts.high}）`)
      return summary
    }

    if (action === 'governance') {
      const body = await call('coderef_gov_issues', {
        project_path: root(),
        view: typeof params.view === 'string' && params.view.length > 0 ? params.view : 'open',
        background: false,
      }, ACTION_TIMEOUTS.governance)
      if (!isObject(body) || body.ok !== true) {
        throw new Error(`治理台账读不到：${String(body?.error ?? '内核没有以 ok:true 回答')}`)
      }
      const open = Number(body.count)
      if (!Number.isInteger(open) || open < 0) throw new Error('治理台账返回体缺少在途条数')
      const counts = isObject(body.status_counts) ? body.status_counts : {}
      const summary = {
        ok: true,
        source: 'trigger',
        open,
        view: String(body.view ?? params.view ?? 'open'),
        counts,
        durationMs: now() - started,
      }
      // 只在真有在途项时发 pending：0 件不是「待确认」，不能拿同一个事件名冒充。
      if (open > 0) say('governance.pending', summary, meta)
      log?.info?.(`coderef-dsh: 触发治理查询完成（在途 ${open} 件）`)
      return summary
    }

    if (action === 'dream') {
      const job = typeof params.job === 'string' && params.job.length > 0 ? params.job : 'false_memory_check'
      const body = await call('coderef_dream', {
        action: 'run',
        project_path: root(),
        job,
        background: false,
      }, ACTION_TIMEOUTS.dream)
      const status = String(body?.status ?? '').toUpperCase()
      if (status === 'ERROR' || status === 'FAILED') {
        throw new Error(`梦执行失败：${String(body?.error ?? body?.reason ?? '未知')}`)
      }
      const notes = isObject(body?.notes) ? body.notes : {}
      const summary = {
        ok: true,
        source: 'trigger',
        job,
        status: status || 'UNKNOWN',
        added: Number(notes.added ?? 0),
        verified: Number(notes.verified ?? 0),
        rejected: Number(notes.rejected ?? 0),
        durationMs: now() - started,
      }
      say('dream.finished', summary, meta)
      log?.info?.(`coderef-dsh: 触发梦完成（${job}，status=${summary.status}）`)
      return summary
    }

    if (action === 'recover') {
      const body = await call('coderef_operation_memory', {
        action: 'recover',
        project_path: root(),
      }, ACTION_TIMEOUTS.recover)
      const tools = Array.isArray(body?.env_tools) ? body.env_tools : []
      const summary = {
        ok: true,
        source: 'trigger',
        items: tools.length,
        status: String(body?.status ?? ''),
        durationMs: now() - started,
      }
      say('recover.finished', summary, meta)
      log?.info?.(`coderef-dsh: 触发上下文恢复完成（${summary.items} 项环境事实）`)
      return summary
    }

    throw new Error(`未知动作：${String(action)}`)
  }
}
