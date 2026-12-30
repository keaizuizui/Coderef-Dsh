/**
 * 人话报告质量回归（issue #33）。
 *
 * 真实工作区形状：17 个源码文件 / 20 条 findings
 * （1 high 路径穿越 + 8 medium matu 缺失项 + 2 low + 9 info 纯建议），
 * 五条流程都还没开始。
 *
 * 这里不看「有没有渲染」，只看「读者拿到的是不是具体、不重复、可行动的话」：
 *   - 不再出现大段重复通用句 / 固定三问 / 二选一选项；
 *   - 危险项（含 high / medium 可行动项）带具体风险说明与动作；
 *   - .gitignore 不再套「配置 / 密钥」类比，README 不再落到万能「隐患」句；
 *   - matu 工程化项收敛成简短清单，同一条建议不会既在「不用你管」又在正文重复；
 *   - 未运行流程只占一行，不铺成整张表；
 *   - 装配后的报告里「如果只做一件事」「我按判定要处理的」各只出现一次。
 */
import assert from 'node:assert/strict'

import { assemblePlainReports } from '../src/report/assemble.js'
import { renderFlowReport } from '../src/report/flow-plain.js'
import { renderTechReport } from '../src/report/tech-plain.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const CATEGORY_OF = {
  'MAT-TEST-01': 'testing', 'MAT-TEST-02': 'testing', 'MAT-TEST-03': 'testing',
  'MAT-CI-01': 'cicd', 'MAT-CI-02': 'cicd', 'MAT-CI-03': 'cicd',
  'MAT-MON-01': 'monitoring', 'MAT-MON-02': 'monitoring', 'MAT-MON-03': 'monitoring',
  'MAT-CFG-01': 'config', 'MAT-CFG-02': 'config', 'MAT-CFG-03': 'config', 'MAT-CFG-04': 'config',
  'MAT-DEP-01': 'deps', 'MAT-DEP-02': 'deps',
  'MAT-QLY-01': 'quality', 'MAT-QLY-02': 'quality', 'MAT-QLY-03': 'quality',
  'MAT-DOC-01': 'docs', 'MAT-DOC-02': 'docs',
}

/** 造一条 matu 检查结果：warn → info / advice（纯建议）；fail → medium / defect（可行动项）。 */
function matu(id, name, detail, suggestion, severity = 'medium') {
  const advice = severity === 'info'
  return {
    tool: 'matu',
    category: CATEGORY_OF[id] || 'quality',
    severity,
    kind: advice ? 'advice' : 'defect',
    file_path: '',
    line: 0,
    rule: id,
    title: `[${id}] ${name} - ${advice ? 'warn' : 'fail'}`,
    detail,
    suggestion,
  }
}

/** 与 issue 描述同形的 20 条 findings。 */
const FINDINGS = [
  // 1 high：唯一默认要立即处理的项
  {
    tool: 'agent', category: 'security', severity: 'high', kind: 'defect',
    file_path: 'src/server/files.js', line: 42,
    title: '[AGENT-SEC-PT] 路径穿越',
    detail: '用户输入直接拼进文件路径：path.join(baseDir, req.query.name)',
    suggestion: '对输入做路径规范化并校验在允许的根目录内，拒绝 .. 与绝对路径',
  },
  // 8 medium：matu 缺失/未通过项（可行动的中危项）
  matu('MAT-TEST-01', '测试框架', '未检测到任何测试框架（vitest / jest 等）',
    '在 package.json 的 devDependencies 中加入 vitest，并创建 *.test.ts 用例'),
  matu('MAT-TEST-02', '测试文件', '未检测到测试目录或测试文件',
    '创建 tests/ 或 __tests__ 目录，写 *.test.ts 用例'),
  matu('MAT-CI-01', 'CI/CD 流水线', '未检测到任何 CI/CD 自动化流水线',
    '创建 .github/workflows/test.yml，配置 GitHub Actions 自动运行测试'),
  matu('MAT-MON-01', '日志系统', '未检测到任何日志系统',
    '引入 pino / winston 统一日志输出，或至少用 console 分级记录关键操作'),
  matu('MAT-CFG-01', '环境变量', '未检测到环境变量管理（dotenv 或 .env 文件）',
    '引入 dotenv 读取 .env，不要把 Key 硬编码进代码'),
  matu('MAT-CFG-04', '.gitignore', '未检测到 .gitignore 文件',
    '创建 .gitignore 文件，添加 .env、node_modules/ 等，防止意外提交敏感文件'),
  matu('MAT-DEP-01', '依赖声明', '未检测到 package.json',
    '创建 package.json 并在 dependencies/devDependencies 中声明依赖'),
  matu('MAT-DOC-01', 'README 文档', '未检测到 README.md 文件',
    '创建 README.md，说明项目是什么、如何安装、如何使用'),
  // 9 info：纯建议 / 告知项
  matu('MAT-TEST-03', '测试覆盖率', '未检测到测试覆盖率工具（c8 / nyc / vitest --coverage）',
    '加入 c8 或使用 vitest --coverage 输出覆盖率报告', 'info'),
  matu('MAT-CI-03', '任务自动化', '未检测到 Makefile 或类似任务自动化文件',
    '在 package.json 的 scripts 中添加 test / build 等常用命令', 'info'),
  matu('MAT-MON-02', '错误追踪', '未检测到错误追踪服务（如 Sentry）',
    '集成 Sentry 自动捕获和报告线上错误', 'info'),
  matu('MAT-DEP-02', '依赖锁定', '未检测到依赖锁文件（package-lock.json / pnpm-lock.yaml / yarn.lock）',
    '提交 lock 文件锁定依赖版本，保证构建可复现', 'info'),
  matu('MAT-QLY-01', '类型检查', '未检测到 TypeScript 类型检查',
    '引入 TypeScript 并开启 strict，在编译期发现类型错误', 'info'),
  matu('MAT-QLY-02', '代码格式化', '未检测到代码格式化工具（prettier / biome / eslint）',
    '引入 prettier 或 biome，提交前统一格式化代码', 'info'),
  matu('MAT-QLY-03', 'Pre-commit 钩子', '未检测到 pre-commit 配置',
    '配置 pre-commit（JS 可用 husky + lint-staged）', 'info'),
  matu('MAT-DOC-02', 'API 文档', 'FastAPI 项目，确认 /docs 端点是否可访问',
    '确认接口文档可访问并保持更新', 'info'),
  {
    tool: 'gov', category: 'quality', severity: 'info', kind: 'advice',
    title: '[GOV-QLY-02] 命名风格提示',
    detail: '两处函数命名风格不一致', suggestion: '统一成驼峰命名',
  },
  // 2 low：低优先级告知
  {
    tool: 'sca', category: 'dependency_scan', severity: 'low', kind: 'defect',
    title: '依赖扫描完成：未发现已知漏洞',
  },
  {
    tool: 'simp', category: 'quality', severity: 'low', kind: 'advice',
    title: '[SIMP-01] 可以合并的重复分支', file_path: 'src/util.js', line: 18,
    detail: '两个分支返回同样的值', suggestion: '合并成一个条件表达式',
  },
]

const HEALTH = {
  ok: true, audit_ran: true, score: 61, findings_count: 20,
  tally: { high: 1, medium: 8, low: 2 },
}
const EMPTY_CHAINS = { probe: null, retrofit: null, asset: null, governance: null, resident: null }

function assemble(askHuman = false) {
  return assemblePlainReports({
    health: HEALTH,
    findings: FINDINGS,
    dimensions: [],
    chains: EMPTY_CHAINS,
    meta: { project: 'sample-project', scannedFiles: 17 },
    askHuman,
  })
}

const assembled = assemble(false)
const TECH = renderTechReport(FINDINGS, { scannedFiles: 17 }, false)
const FLOW = renderFlowReport(EMPTY_CHAINS)

/** 某个小节正文（到下一个 ## 或文末）。 */
function sectionOf(markdown, prefix) {
  const lines = String(markdown).split('\n')
  const out = []
  let on = false
  for (const line of lines) {
    if (/^##\s+/.test(line)) on = line.replace(/^##\s+/, '').trim().startsWith(prefix)
    if (on) out.push(line)
  }
  return out.join('\n')
}

check('样本形状与 issue 一致：17 文件 / 20 findings（1 high + 8 medium + 2 low + 9 info）', () => {
  assert.equal(FINDINGS.length, 20)
  const by = (sev) => FINDINGS.filter(f => f.severity === sev).length
  assert.equal(by('high'), 1)
  assert.equal(by('medium'), 8)
  assert.equal(by('low'), 2)
  assert.equal(by('info'), 9)
  assert.ok(assembled.markdown.includes('这次检查了 17 个文件，发现 20 条'))
})

check('不再出现大段重复通用句、固定三问与二选一选项', () => {
  for (const bad of [
    '这是一处需要留意的隐患',
    '平时不显眼，出事时影响不小',
    '不处理的话，问题会在关键时刻冒出来',
    '像把重要设置随手写在便签上',
    '谁路过都能看到',
    '**这是什么意思？**',
    '**为什么重要？**',
    '**你需要做什么？**',
    '选项：',
    '工作量 视情况',
  ]) {
    assert.equal(assembled.markdown.includes(bad), false, `报告里不应再出现「${bad}」`)
  }
  // 任何一句 >= 10 字的片段都不应在整份报告里重复出现。
  const seen = new Map()
  for (const piece of assembled.markdown.split(/[。\n；]/)) {
    const text = piece.trim()
    if (text.length < 10) continue
    seen.set(text, (seen.get(text) || 0) + 1)
  }
  const repeated = [...seen.entries()].filter(([, count]) => count > 1)
  assert.deepEqual(repeated, [], `出现重复句子：${JSON.stringify(repeated)}`)
})

check('high 路径穿越：给出规则名 / 位置 / 实际触发 / 具体风险与动作', () => {
  const must = sectionOf(TECH, '我按判定要处理的')
  assert.ok(must.includes('### 问题 1：路径穿越'), must)
  assert.ok(must.includes('规则 AGENT-SEC-PT'))
  assert.ok(must.includes('src/server/files.js:42'))
  assert.ok(must.includes('path.join(baseDir, req.query.name)'), '应展示实际触发内容')
  assert.ok(must.includes('逃出目标目录'))
  assert.ok(must.includes('任意文件'))
  assert.ok(must.includes('建议动作'))
  assert.ok(must.includes('规范化'))
  assert.ok(!must.includes('这是一处需要留意的隐患'))
})

check('.gitignore 不再套「配置 / 密钥」类比，并说明构建产物/缓存/密钥被提交的实际影响', () => {
  const discuss = sectionOf(TECH, '可以商量着办的')
  assert.ok(discuss.includes('规则 MAT-CFG-04'))
  assert.ok(discuss.includes('.gitignore'))
  assert.ok(discuss.includes('构建产物'))
  assert.ok(discuss.includes('缓存'))
  assert.ok(discuss.includes('node_modules'))
  assert.ok(discuss.includes('被一起提交进仓库'))
  assert.ok(!discuss.includes('像把重要设置随手写在便签上'))
  assert.ok(!discuss.includes('谁路过都能看到'))
  assert.ok(!discuss.includes('配置不当会让项目在换环境时跑不起来'))
})

check('README 文档缺失说明「新人无法上手 / 没有运行说明」，不落万能「隐患」句', () => {
  const discuss = sectionOf(TECH, '可以商量着办的')
  assert.ok(discuss.includes('规则 MAT-DOC-01'))
  assert.ok(discuss.includes('新人'))
  assert.ok(discuss.includes('怎么运行') || discuss.includes('运行说明'))
  assert.ok(discuss.includes('README'))
  assert.ok(!discuss.includes('不处理的话，问题会在关键时刻冒出来'))
})

check('8 条 medium matu 可行动项收敛为简短清单，不再逐条展开成「问题 2–9」', () => {
  const discuss = sectionOf(TECH, '可以商量着办的')
  assert.ok(discuss.includes('### 工程化补强清单'))
  assert.equal(discuss.includes('### 问题 2'), false)
  assert.equal(discuss.includes('### 问题 3'), false)
  for (const id of ['MAT-TEST-01', 'MAT-TEST-02', 'MAT-CI-01', 'MAT-MON-01', 'MAT-CFG-01', 'MAT-CFG-04', 'MAT-DEP-01', 'MAT-DOC-01']) {
    assert.ok(discuss.includes(id), `清单里应有 ${id}`)
  }
  // 每条都带具体风险与动作，而不是空泛模板
  const risks = discuss.split('\n').filter(line => line.startsWith('- ') && line.includes('风险：'))
  assert.ok(risks.length >= 8, `应至少有 8 条带具体风险的清单项，实际 ${risks.length}`)
  assert.ok(risks.every(line => line.includes('建议动作：') && line.includes('实际触发：')))
})

check('同一批 matu 建议不会既在「不用你管」又在正文重复列出', () => {
  const ignorePart = sectionOf(TECH, '先说不用你管的')
  const actionPart = TECH.slice(TECH.indexOf('## 我按判定要处理的'))
  const discussIds = ['MAT-TEST-01', 'MAT-TEST-02', 'MAT-CI-01', 'MAT-MON-01', 'MAT-CFG-01', 'MAT-CFG-04', 'MAT-DEP-01', 'MAT-DOC-01']
  const infoIds = ['MAT-TEST-03', 'MAT-CI-03', 'MAT-MON-02', 'MAT-DEP-02', 'MAT-QLY-01', 'MAT-QLY-02', 'MAT-QLY-03', 'MAT-DOC-02']
  for (const id of discussIds) {
    assert.ok(actionPart.includes(id), `可行动项 ${id} 应在正文`)
    assert.equal(ignorePart.includes(id), false, `${id} 不应同时出现在「不用你管」`)
  }
  for (const id of infoIds) {
    assert.ok(ignorePart.includes(id), `纯建议 ${id} 应在「不用你管」清单里`)
    assert.equal(actionPart.includes(id), false, `${id} 不应同时展开在正文`)
  }
  // 顶部口径：11 条不用你管（9 info + 2 low），9 条要关注（1 high + 8 medium）
  assert.ok(TECH.includes('其中 11 条不用你管'))
  assert.ok(TECH.includes('（建议 11）'))
  assert.ok(TECH.includes('其中 9 条我按判定处理'))
})

check('重复同一 matu 规则的两条 findings 只给一条建议（带 2 条计数）', () => {
  const dup = renderTechReport([
    matu('MAT-CFG-04', '.gitignore', '未检测到 .gitignore 文件', '创建 .gitignore 并忽略 .env、node_modules/'),
    matu('MAT-CFG-04', '.gitignore', '未检测到 .gitignore 文件', '创建 .gitignore 并忽略 .env、node_modules/'),
  ])
  const discuss = sectionOf(dup, '可以商量着办的')
  assert.equal(discuss.split('.gitignore 缺失或忽略项不全').length - 1, 1, '同一规则在清单里只应出现一次')
  assert.ok(discuss.includes('2 条'))
  assert.equal(dup.split('构建产物（dist/build）').length - 1, 1, '风险说明不应重复两遍')
})

check('未运行流程只占一行、不产生表格', () => {
  assert.equal(FLOW.split('\n').some(line => line.startsWith('|')), false, '5 条流程都没开始，不应有表格')
  assert.equal((FLOW.match(/还没开始（5 条）/g) || []).length, 1)
  const collapsed = FLOW.split('\n').filter(line => line.startsWith('还没开始（5 条）'))
  assert.equal(collapsed.length, 1)
  for (const name of ['改动前的七步检查', '存量改造（反推需求）', '可复用设计沉淀', '整体治理五阶段', '后台自动检查']) {
    assert.ok(collapsed[0].includes(name), `折叠行缺少「${name}」`)
  }
  assert.equal(assembled.markdown.includes('| 流程 |'), false)
})

check('装配后「如果只做一件事」「我按判定要处理的」各只出现一次', () => {
  const countLine = (md, head) => md.split('\n').filter(line => line.startsWith(head)).length
  assert.equal(countLine(assembled.markdown, '## 如果只做一件事'), 1)
  assert.equal(countLine(assembled.markdown, '## 我按判定要处理的'), 1)
  // 单独看技术汇报仍然完整保留这两节
  assert.equal(countLine(TECH, '## 如果只做一件事'), 1)
  assert.equal(countLine(TECH, '## 我按判定要处理的'), 1)
  // HTML 也不重复
  assert.equal((assembled.html.match(/<h2>如果只做一件事<\/h2>/g) || []).length, 1)
  assert.equal((assembled.html.match(/<h2>我按判定要处理的/g) || []).length, 1)
  // askHuman 模式下「如果只做一件事」同样只出现一次（两份「需要你拍板的（N 条）」用于对照口径，保留）
  const human = assemble(true)
  assert.equal(countLine(human.markdown, '## 如果只做一件事'), 1)
  assert.equal(countLine(human.markdown, '## 需要你拍板的（1 条）'), 2)
})

check('报告不残留带方括号的原始规则编号', () => {
  assert.equal(/\[[A-Z]+-[A-Z]+-\d+\]/.test(assembled.markdown), false, '不应残留 [RULE-ID]')
  assert.equal(/\[[A-Z]+-[A-Z]+-\d+\]/.test(TECH), false)
  // 但规则名本身要给出（纯文本）
  assert.ok(TECH.includes('AGENT-SEC-PT'))
  assert.ok(TECH.includes('MAT-CFG-04'))
})

check('相同输入渲染稳定（纯函数）', () => {
  assert.equal(renderTechReport(FINDINGS, { scannedFiles: 17 }, false), TECH)
  assert.equal(renderFlowReport(EMPTY_CHAINS), FLOW)
})

check('MAT-CFG-03 硬编码密钥不进工程化补强清单：独立成问题块，也不被当成“只做一件事”', () => {
  const findings = [
    matu('MAT-CFG-03', '敏感信息泄露', '检测到代码中可能包含硬编码的 API Key 或密码',
      '把密钥移到环境变量或配置中心，并轮换已泄露的密钥'),
    matu('MAT-CFG-04', '.gitignore', '未检测到 .gitignore 文件',
      '创建 .gitignore 文件，添加 .env、node_modules/ 等，防止意外提交敏感文件'),
    { tool: 'x', category: 'quality', severity: 'medium', kind: 'defect', title: '[X-PERF-01] 循环里重复查库' },
  ]
  const out = renderTechReport(findings, {}, false)
  const actions = sectionOf(out, '可以商量着办的')
  assert.ok(actions.includes('### 问题 1：代码里疑似硬编码了 API Key 或密码'), actions)
  assert.ok(actions.includes('规则 MAT-CFG-03'))
  assert.ok(actions.includes('### 工程化补强清单'))
  const checklist = actions.slice(actions.indexOf('### 工程化补强清单'))
  assert.equal(checklist.includes('MAT-CFG-03'), false, '硬编码密钥不得进可排期的补强清单')
  assert.ok(checklist.includes('MAT-CFG-04'), '普通 matu 项仍在补强清单')
  const one = out.split('## 如果只做一件事')[1]
  assert.ok(one.includes('循环里重复查库'), `有普通问题时 one-thing 应优先普通问题：${one}`)
  assert.equal(one.includes('硬编码'), false, '不得把硬编码密钥当只做一件事')
})

console.log(`\n  ${passed} checks passed`)
