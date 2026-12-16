/**
 * 梦的落盘契约：先出 diff、人确认、再写、可回滚（Synthadoc 的 confirm-before-write）。
 *
 * 为什么需要它：梦是自动产出的假设集合，让「自动维护」敢动手的前提是**可回退**。
 * 所以写盘被拆成三步，每一步都有明确的出口：
 *
 *   plan    产出 diff 预览（新增 / 删除 / 行数），不碰磁盘；
 *   apply   只有 `confirm:true` 才写；写前把旧正文按内容哈希快照下来；
 *   rollback 回滚前先把「当前正文」再存一份，保证回滚本身也可撤销。
 *
 * 三条克制：
 *   1. 不自动写：宿主侧任何自动流程都不调用 apply（只有人跑的
 *      `scripts/dream-apply.mjs` 会），模型也没有写入口。
 *   2. 审计追加：每次 apply / rollback 落一条 `dream-audit.jsonl`
 *      （哈希 + 行数 + 操作人），能回答「改了什么、何时改的」。
 *   3. 失败不出半截文件：先写临时文件再 rename。
 *
 * 只用 `node:` 内置。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * @param {string} text
 * @returns {string}
 */
function hashOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

/**
 * 行级 diff：按「多重集合差」给出新增与删除的行，并生成人读预览。
 *
 * 这不是最小编辑距离（梦的正文不长，能看懂比能省行重要），但它保证一条：
 * 预览里 `-` 的行在写入后一定消失，`+` 的行一定出现。
 *
 * @param {{ current?: string, next: string, file?: string }} input
 * @returns {{
 *   ok: boolean, file: string, empty: boolean,
 *   diff: { added: string[], removed: string[], addedCount: number, removedCount: number },
 *   preview: string,
 * }}
 */
export function planDreamApply({ current = '', next = '', file = '.coderef/dream/DREAM.md' } = {}) {
  const before = String(current).split(/\r?\n/u)
  const after = String(next).split(/\r?\n/u)
  /** @type {Map<string, number>} */
  const beforeCount = new Map()
  for (const line of before) beforeCount.set(line, (beforeCount.get(line) ?? 0) + 1)
  /** @type {Map<string, number>} */
  const afterCount = new Map()
  for (const line of after) afterCount.set(line, (afterCount.get(line) ?? 0) + 1)

  const removed = []
  for (const [line, count] of beforeCount) {
    const kept = afterCount.get(line) ?? 0
    for (let i = 0; i < count - kept; i += 1) removed.push(line)
  }
  const added = []
  for (const [line, count] of afterCount) {
    const existing = beforeCount.get(line) ?? 0
    for (let i = 0; i < count - existing; i += 1) added.push(line)
  }

  const previewLines = [
    `# 梦落盘预览：${file}`,
    `# 现状 ${before.length} 行 → 写入后 ${after.length} 行；新增 ${added.length} 行 / 删除 ${removed.length} 行`,
  ]
  for (const line of removed) if (line.trim().length > 0) previewLines.push(`- ${line}`)
  for (const line of added) if (line.trim().length > 0) previewLines.push(`+ ${line}`)
  if (added.length === 0 && removed.length === 0) previewLines.push('# 没有差异：不写盘')

  return {
    ok: true,
    file: String(file),
    empty: added.length === 0 && removed.length === 0,
    diff: { added, removed, addedCount: added.length, removedCount: removed.length },
    preview: previewLines.join('\n'),
  }
}

/**
 * 读现状（文件不存在 = 空正文，不是错误）。
 * @param {string} file
 * @returns {{ ok: boolean, text: string, exists: boolean, reason?: string }}
 */
export function readDreamFile(file) {
  try {
    return { ok: true, text: readFileSync(file, 'utf8'), exists: true }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, text: '', exists: false }
    return { ok: false, text: '', exists: false, reason: `读取失败：${String(error?.message ?? error)}` }
  }
}

/**
 * 原子写：先写临时文件再 rename，避免半截文件。
 * @param {string} file
 * @param {string} text
 */
function writeAtomic(file, text) {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.${basename(file)}.${hashOf(text)}.tmp`)
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
}

/**
 * 快照：按内容哈希命名，同一份内容只会留下同一个备份（可复现、不堆文件）。
 * @param {string} file
 * @param {string} snapshotDir
 * @param {string} prefix
 * @returns {string} 备份路径，'' 表示源文件不存在
 */
function snapshot(file, snapshotDir, prefix) {
  if (!existsSync(file)) return ''
  const text = readFileSync(file, 'utf8')
  if (!existsSync(snapshotDir)) mkdirSync(snapshotDir, { recursive: true })
  const target = join(snapshotDir, `${prefix}.${basename(file)}.${hashOf(text)}.bak`)
  if (!existsSync(target)) writeFileSync(target, text, 'utf8')
  return target
}

/**
 * @param {{ auditFile?: string, record: Record<string, any> }} input
 * @returns {string} 审计文件路径
 */
function appendAudit({ auditFile, record }) {
  if (typeof auditFile !== 'string' || auditFile.length === 0) return ''
  try {
    const dir = dirname(auditFile)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(auditFile, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // 审计失败只影响可查性，不能让已经写好的正文回退。
  }
  return auditFile
}

/**
 * 应用计划。**没有 confirm 就一定不写盘**。
 *
 * @param {object} input
 * @param {string} input.file 目标正文（DREAM.md）
 * @param {any} input.plan `planDreamApply` 的返回
 * @param {string} input.next 要写入的正文
 * @param {boolean} [input.confirm]
 * @param {string} [input.snapshotDir]
 * @param {string} [input.auditFile]
 * @param {string} [input.by]
 * @param {string} [input.reason]
 * @param {() => number} [input.now]
 * @returns {{ ok: boolean, applied: boolean, backup?: string, reason?: string, preview?: string }}
 */
export function applyDreamPlan({
  file,
  plan,
  next,
  confirm = false,
  snapshotDir,
  auditFile,
  by = '',
  reason = '',
  now = () => Date.now(),
} = {}) {
  if (plan === null || typeof plan !== 'object' || plan.ok !== true) {
    return { ok: false, applied: false, reason: '缺少有效的落盘计划' }
  }
  if (confirm !== true) {
    return { ok: false, applied: false, reason: '未确认：只出 diff 预览，不写盘', preview: plan.preview }
  }
  if (plan.empty === true) {
    return { ok: true, applied: false, reason: '没有差异，未写盘', preview: plan.preview }
  }
  const exists = existsSync(file)
  const before = exists ? readFileSync(file, 'utf8') : ''
  const dir = typeof snapshotDir === 'string' && snapshotDir.length > 0 ? snapshotDir : join(dirname(file), 'snapshots')
  try {
    const backup = snapshot(file, dir, 'pre-apply')
    writeAtomic(file, String(next))
    appendAudit({
      auditFile,
      record: {
        ts: new Date(now()).toISOString(),
        action: 'dream_apply',
        file: String(file),
        backup,
        added: plan.diff.addedCount,
        removed: plan.diff.removedCount,
        hashBefore: exists ? hashOf(before) : '',
        hashAfter: hashOf(String(next)),
        by: String(by),
        reason: String(reason),
      },
    })
    return { ok: true, applied: true, backup }
  } catch (error) {
    return { ok: false, applied: false, reason: `写入失败：${String(error?.message ?? error)}` }
  }
}

/**
 * 回滚：恢复到某个备份。回滚前先把当前正文也快照一份（回滚本身可撤销）。
 *
 * @param {object} input
 * @param {string} input.file
 * @param {string} input.backup
 * @param {string} [input.snapshotDir]
 * @param {string} [input.auditFile]
 * @param {string} [input.by]
 * @param {() => number} [input.now]
 * @returns {{ ok: boolean, restored?: boolean, undoBackup?: string, reason?: string }}
 */
export function rollbackDreamApply({ file, backup, snapshotDir, auditFile, by = '', now = () => Date.now() } = {}) {
  if (typeof backup !== 'string' || backup.length === 0) return { ok: false, reason: '缺少备份路径' }
  if (!existsSync(backup)) return { ok: false, reason: `备份不存在：${backup}` }
  const dir = typeof snapshotDir === 'string' && snapshotDir.length > 0 ? snapshotDir : join(dirname(file), 'snapshots')
  try {
    const undoBackup = snapshot(file, dir, 'pre-rollback')
    const text = readFileSync(backup, 'utf8')
    writeAtomic(file, text)
    appendAudit({
      auditFile,
      record: {
        ts: new Date(now()).toISOString(),
        action: 'dream_rollback',
        file: String(file),
        backup,
        undoBackup,
        hashAfter: hashOf(text),
        by: String(by),
      },
    })
    return { ok: true, restored: true, undoBackup }
  } catch (error) {
    return { ok: false, reason: `回滚失败：${String(error?.message ?? error)}` }
  }
}
