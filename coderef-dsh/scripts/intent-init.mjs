#!/usr/bin/env node
/**
 * 意图目录初始化：只建「草案」，绝不生成 confirmed。
 *
 * 为什么需要这个入口：`intent/` 是项目自己的治理资产，不是插件目录。新项目
 * 第一次跑插件时，`loadIntents()` 只会说「未找到意图目录」，用户不知道下一步
 * 该干什么——于是要么放弃，要么让 AI 直接写一份 `confirmed` 的规则。后者是最
 * 坏的结果：一条没人看过、却被守卫生效的约束。
 *
 * 所以这里只做三件事：
 *   1. 建 `intent/.proposals/`（草案区，不是生效区）；
 *   2. 写一份 L2 / status=open 的草案，内容全是 TODO 占位；
 *   3. 打印「接下来人工要做什么」——补全、然后由人决定是否确认。
 *
 * 三条硬约束：
 *   - 目标文件已存在就拒绝（`wx` 写入），绝不覆盖别人的草案；
 *   - 永远不写 `status: "confirmed"`，也不写 `intent/<id>.json`；
 *   - L2 不带 `compiles_to`（schema 也禁止），所以草案不可能进 guard。
 *
 * 用法：
 *   node scripts/intent-init.mjs [--project <项目根>] [--id L2-0001]
 *                                [--title "..."] [--skill coderef-audit]
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `用法：node scripts/intent-init.mjs [--project <项目根>] [--id L2-0001] [--title "标题"] [--skill coderef-audit]

只创建 intent/.proposals/ 下的 L2 草案（status=open，全是 TODO）。
不会生成任何 confirmed 意图，也不会写入 intent/ 根目录。`

/**
 * 极简参数解析：只认本脚本自己声明的几个开关，未知参数直接报错，
 * 免得用户以为某个拼错的开关生效了。
 * @param {string[]} argv
 * @returns {{ project?: string, id?: string, title?: string, skill?: string, help?: boolean }}
 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      out.help = true
      continue
    }
    const match = /^--(project|id|title|skill)(?:=(.*))?$/.exec(arg)
    if (match === null) throw new Error(`未知参数：${arg}`)
    const name = match[1]
    const value = match[2] !== undefined ? match[2] : argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} 缺少取值`)
    if (match[2] === undefined) i += 1
    out[name] = value
  }
  return out
}

/** 已有意图/草案里出现过的 L2 编号，用来挑下一个空位。 */
function usedIds(dir) {
  const ids = new Set()
  const scan = target => {
    if (!existsSync(target)) return
    for (const name of readdirSync(target)) {
      if (!name.endsWith('.json')) continue
      const match = /^(L2-\d+)\.json$/i.exec(name)
      if (match !== null) ids.add(match[1].toUpperCase())
    }
  }
  scan(dir)
  scan(join(dir, '.proposals'))
  return ids
}

/** @param {Set<string>} used */
function nextId(used) {
  for (let n = 1; n <= 9999; n += 1) {
    const id = `L2-${String(n).padStart(4, '0')}`
    if (!used.has(id)) return id
  }
  throw new Error('L2 编号已用尽（0001–9999）')
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${String(error?.message ?? error)}\n\n${USAGE}`)
    return 2
  }
  if (args.help === true) {
    console.log(USAGE)
    return 0
  }

  const root = resolve(args.project ?? process.cwd())
  const intentDir = join(root, 'intent')
  const proposalDir = join(intentDir, '.proposals')
  if (!existsSync(root)) {
    console.error(`项目根不存在：${root}`)
    return 2
  }

  const id = (args.id ?? nextId(usedIds(intentDir))).toUpperCase()
  if (!/^L2-\d{1,4}$/.test(id)) {
    console.error(`草案编号只接受 L2-XXXX（本脚本只建课题草案），收到：${id}`)
    return 2
  }
  const confirmedPath = join(intentDir, `${id}.json`)
  const proposalPath = join(proposalDir, `${id}.json`)
  if (existsSync(confirmedPath)) {
    console.error(`已存在生效意图 ${confirmedPath}：拒绝覆盖，也不会把它改回草案。`)
    return 1
  }
  if (existsSync(proposalPath)) {
    console.error(`草案已存在 ${proposalPath}：拒绝覆盖。要新建请换一个 --id。`)
    return 1
  }

  const title = typeof args.title === 'string' && args.title.trim().length > 0
    ? args.title.trim()
    : 'TODO：一句话说明这个课题要判定什么'
  const draft = {
    id,
    tier: 'L2',
    // 只可能是 open：confirmed 必须由人写，AI 和脚本都不代签。
    status: 'open',
    title,
    statement: 'TODO：把要判定的问题写成一句可讨论的话（还不是约束）。',
    skill_hint: typeof args.skill === 'string' && args.skill.trim().length > 0 ? args.skill.trim() : 'coderef-audit',
    open_questions: [
      'TODO：这个课题成立需要哪些证据？',
      'TODO：判定边界是什么（哪些情况算、哪些不算）？',
    ],
    provenance: {
      source: 'intent-init',
      note: '由 scripts/intent-init.mjs 生成的草案；补全后需人工确认，脚本不代签。',
    },
  }

  try {
    mkdirSync(proposalDir, { recursive: true })
    // wx：目标存在就失败，绝不覆盖。
    writeFileSync(proposalPath, `${JSON.stringify(draft, null, 2)}\n`, { flag: 'wx' })
  } catch (error) {
    console.error(`写入草案失败：${String(error?.message ?? error)}`)
    return 1
  }

  console.log([
    `已创建草案：${proposalPath}`,
    '',
    '接下来由人完成（脚本不会替你做）：',
    '  1. 补全 title / statement / open_questions，把 TODO 换成真实内容；',
    '  2. 想清楚它是否真的可判定——可判定才升级为 L0/L1 并写 compiles_to；',
    '  3. 人确认后把 status 改成 confirmed，移到 intent/ 根目录（AI 不得代签）。',
    '',
    '在此之前：草案不是约束，注入里只会显示「有 1 条意图草案待人工确认」。',
  ].join('\n'))
  return 0
}

// 直接执行才跑 main；被测试 import 时只拿导出，不产生副作用。
const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) process.exitCode = main()

export { main, nextId, parseArgs, usedIds }
