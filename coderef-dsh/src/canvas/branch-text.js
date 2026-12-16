/**
 * T8：分支式流程文本（画布「看分支流」面板）。
 *
 * 形态固定为图 B：主干唯一、向下 `↓`；旁支 `├── 条件? → 结论（分级）`；
 * 结尾必须给出结论与**合法出口**（「维持现状」不是失败）。
 *
 * 条件只能引用已记录状态：
 *   - 四态事实（ordered / in_pipeline / outside / missing）→ 由状态派生的旁支；
 *   - 人写在 target_arch 的 branches[].condition → 单独一节原样列出。
 * 这里不生成任何「如果用户想…」这类推断条件。
 */

const STATUS_MAIN = {
  ordered: '确证（顺序也确证）',
  in_pipeline: '在链上，顺序未确证',
  outside: '管线外，需复核',
  missing: '项目里没有这个符号',
}

const STATUS_BRANCH = {
  ordered: '主干继续（已确证）',
  in_pipeline: '旁支结论：只能确证「在链上」，不能确证「按序」（次优）',
  outside: '旁支结论：要运行时打点或人工确认（妥协）',
  missing: '旁支结论：换实现或确认期望流程（放弃/重定）',
}

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 把连续同状态的步骤合成一段：19 步不至于把面板撑爆，计数不丢。
 * @param {Array<any>} steps
 */
function groupSteps(steps) {
  const groups = []
  for (const step of steps) {
    const last = groups[groups.length - 1]
    if (last !== undefined && last.status === step.status) {
      last.steps.push(step)
      continue
    }
    groups.push({ status: step.status, steps: [step] })
  }
  return groups
}

/**
 * 生成分支流文本。
 *
 * @param {any} model 画布模型（需要 model.replay 与 model.flow）
 * @param {{ title?: string }} [options]
 * @returns {string|null} 没有回放时返回 null（面板应说明「这次没跑路径」）
 */
export function branchText(model, options = {}) {
  const replay = model?.replay
  if (replay === null || replay === undefined) return null
  const steps = Array.isArray(replay.steps) ? replay.steps : []
  if (steps.length === 0) return null

  const lines = []
  const title = nonEmpty(options.title)
    ? options.title
    : (model?.flow?.name ? `业务流：${model.flow.name}` : '沿一条路径走一遍')
  const entry = replay.entry?.node ?? replay.entry?.spec ?? '入口未回显'
  lines.push(`${title}（真实入口：${entry}）`)

  const counts = {}
  for (const step of steps) counts[step.status] = (counts[step.status] ?? 0) + 1
  const summary = Object.entries(counts)
    .map(([status, count]) => `${STATUS_MAIN[status] ?? status} ${count} 步`)
    .join(' / ')
  lines.push(`共 ${steps.length} 步：${summary}`)
  lines.push('')

  const groups = groupSteps(steps)
  groups.forEach((group, index) => {
    const first = group.steps[0]
    const last = group.steps[group.steps.length - 1]
    const head = group.steps.length === 1
      ? `第 ${first.index} 步 ${first.keyword}`
      : `第 ${first.index}–${last.index} 步（${group.steps.length} 步：${first.keyword} … ${last.keyword}）`
    lines.push(`${head}  ${group.status === 'ordered' ? '✔' : '●'} ${STATUS_MAIN[group.status] ?? group.status}`)
    lines.push(`    ├── ${group.status === 'ordered' ? '顺序也能推出来' : '顺序推不出来'}? → ${STATUS_BRANCH[group.status] ?? '状态未知'}`)
    if (index < groups.length - 1) lines.push('    ↓')
  })

  lines.push('')
  lines.push(`结论：${replay.orderConfirmed
    ? '这条链的顺序全部确证。'
    : '这条链只证明了「覆盖」，没有证明「按序执行」。'}`)
  lines.push('出口（合法终点，不是失败）')
  lines.push('    ├── 有运行时打点? → 可把「在管线」升级为「顺序确证」')
  lines.push('    └── 没有? → 维持「在管线」结论，并把它写进给人看的结论里')

  // 人写的条件分支：原样列出，不合并进状态派生旁支，也不改写措辞。
  const declared = declaredBranches(model?.flow)
  if (declared.length > 0) {
    lines.push('')
    lines.push('人写的条件分支（target_arch.business_flows[].steps[].branches，不是代码推断）')
    for (const branch of declared) {
      lines.push(`    ├── ${branch.condition}? → ${branch.typeText}「${branch.target}」`)
    }
  }
  return lines.join('\n')
}

/**
 * 从 L1 业务流里摘出人写的分支（condition 为空的不编，跳过）。
 * @param {any} flow
 */
export function declaredBranches(flow) {
  const out = []
  const steps = Array.isArray(flow?.steps) ? flow.steps : []
  for (const step of steps) {
    for (const branch of Array.isArray(step?.branches) ? step.branches : []) {
      const condition = typeof branch?.condition === 'string' ? branch.condition.trim() : ''
      if (condition.length === 0) continue
      const target = steps.find(item => item?.id === branch?.to)
      out.push({
        step: step.name,
        condition,
        target: target?.name ?? branch?.to ?? '?',
        type: branch?.type ?? 'if',
        typeText: branch?.type === 'loop' ? '回到' : branch?.type === 'fallback' ? '退到' : '去',
      })
    }
  }
  return out
}
