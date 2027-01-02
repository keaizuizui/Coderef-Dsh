/**
 * 技术汇报的人话渲染器（纯函数）。
 *
 * 只做一件事：把审计 findings 翻译成「不懂代码的人也能看懂」的 Markdown。
 *
 * 核心原则：不靠 LLM 编人话，靠「规则 → 人话」的确定性映射。
 * - 先扔掉噪音：明确告诉用户哪些是误报 / 纯建议，不用管；
 * - 具体证据与动作优先：能拿到规则名、文件行号、实际触发内容与修复动作时给具体的；
 *   没有具体映射时宁可简短中性，不套用「隐患 / 密钥」类通用类比；
 * - 可行动项（high / medium）逐条说明风险与动作；matu 工程化补强项收敛成简短清单，
 *   不再逐条展开「三问 + 二选一」；
 * - 最后给「如果只做一件事」。
 *
 * 诚实边界：
 * - 数字全部来自输入，绝不臆造；
 * - 没有 mustDecide 时明说「没有需要你拍板的事」，不编问题；
 * - 输出不残留 [RULE-ID] 这类带方括号的原始规则编号（规则号以纯文本给出）；
 * - 空输入不崩溃，给明确文案。
 *
 * 只 import 共享的误报清单与纯函数，不读写文件，无副作用。
 *
 * 误报判定：默认用发布物里的种子表（`known-false-positives.js`）；调用方通过
 * `fpMatcher` 传入项目自己的 `fp-store` 时，以它为准（种子作为兜底）。
 * 这里只调 matcher 的方法，不直接读盘——报告渲染仍是纯函数。
 */

/** 已知误报规则清单来自共享真源，避免报告/巡检/模型侧各维护一份。 */
import {
  FP_LABELS,
  KNOWN_FALSE_POSITIVES,
  isKnownFalsePositiveRule,
  ruleIdOfTitle,
} from './known-false-positives.js'
import { evidenceTag, unlocatedNote } from './claim-evidence.js'
import { verifyHintFor } from './verify-hints.js'

export { KNOWN_FALSE_POSITIVES } from './known-false-positives.js'

/**
 * 单条规则的人话剧本。键是去掉方括号后的规则 ID。
 * 每条只写两件事：具体风险（为什么值得管）与具体动作（该怎么办）。
 * 不写比喻、不写「先记待办 / 维持现状」式二选一。
 */
const RULE_PLAYBOOK = Object.freeze({
  'AGENT-SEC-PT': {
    title: '路径穿越（外部输入可逃出目标目录）',
    risk: '外部输入被直接拼进文件路径，可以逃出目标目录，可能读取或写入任意文件（配置、密钥、其他用户数据）。',
    action: '不要把用户输入直接拼进路径：规范化后校验结果仍在允许的根目录内，拒绝 .. 与绝对路径，必要时用白名单映射文件名。',
  },
  'AGENT-SEC-34': {
    title: '路径穿越（外部输入可逃出目标目录）',
    risk: '外部输入被直接拼进文件路径，可以逃出目标目录，可能读取或写入任意文件（配置、密钥、其他用户数据）。',
    action: '不要把用户输入直接拼进路径：规范化后校验结果仍在允许的根目录内，拒绝 .. 与绝对路径，必要时用白名单映射文件名。',
  },
  'AGENT-SEC-63': {
    title: '路径穿越（外部输入可逃出目标目录）',
    risk: '外部输入被直接拼进文件路径，可以逃出目标目录，可能读取或写入任意文件（配置、密钥、其他用户数据）。',
    action: '不要把用户输入直接拼进路径：规范化后校验结果仍在允许的根目录内，拒绝 .. 与绝对路径，必要时用白名单映射文件名。',
  },
  'MAT-TEST-01': {
    title: '缺少自动化测试框架',
    risk: '改代码后没有自动测试兜底，改 A 不小心弄坏 B 时没人会发现，只能靠人工手点。',
    action: '在 devDependencies 里加入 vitest（或用 Node 自带的 node --test），先为核心流程写几条用例。',
  },
  'MAT-TEST-02': {
    title: '没有测试文件或测试目录',
    risk: '没有任何可自动跑的测试用例，改动是否引入回归只能靠人工验证，很容易漏。',
    action: '创建 tests/ 或 __tests__ 目录，先为核心模块补几条 *.test.js 用例。',
  },
  'MAT-TEST-03': {
    title: '没有统计测试覆盖率',
    risk: '不清楚哪些代码被测试覆盖，改动高风险区域时心里没底。',
    action: '加入 c8 或在 vitest 中开启 --coverage，先看核心模块的覆盖率。',
  },
  'MAT-CI-01': {
    title: '没有自动跑测试的 CI 流水线',
    risk: '改动合并前不会自动跑测试和检查，小问题容易漏到上线后才被用户发现。',
    action: '创建 .github/workflows/test.yml，配置每次提交 / PR 自动运行测试。',
  },
  'MAT-CI-02': {
    title: '没有 Dockerfile（容器化可选）',
    risk: '需要容器化部署时，环境不一致容易出现「我这儿能跑、你那儿不行」。',
    action: '如需要容器化部署，补一个 Dockerfile；随宿主运行或经 npm 分发的话可忽略。',
  },
  'MAT-CI-03': {
    title: '常用命令没有脚本封装',
    risk: '测试、构建、启动命令散落在各处，每个人记得不一样，交接时容易漏步骤。',
    action: '在 package.json 的 scripts 中加入 test / build / start 等常用命令（或补一个 Makefile）。',
  },
  'MAT-MON-01': {
    title: '没有日志系统，出问题无记录可查',
    risk: '线上出错时没有日志可查，无法定位是哪一步、哪个请求出的问题。',
    action: '引入 pino / winston 统一日志，或至少用 console 分级记录关键操作和错误。',
  },
  'MAT-MON-02': {
    title: '没有接入错误追踪',
    risk: '线上报错只能等用户反馈，拿不到完整堆栈和发生次数。',
    action: '接入 Sentry 等错误追踪服务，自动捕获并上报线上异常。',
  },
  'MAT-MON-03': {
    title: '没有健康检查端点',
    risk: '监控工具无法判断服务是否存活，出问题往往靠人工发现。',
    action: '添加一个 /health 端点，返回 {status: "ok"}，供监控定时探活。',
  },
  'MAT-CFG-01': {
    title: '没有统一的环境变量管理',
    risk: '配置（接口地址、密钥等）容易直接写死在代码里，换环境要改代码，密钥也容易随代码泄露。',
    action: '用 process.env 或 dotenv 读取配置，本地配置放进 .env，并确保 .env 不被提交。',
  },
  'MAT-CFG-02': {
    title: '缺少 .env.example 配置模板',
    risk: '换环境部署时不知道需要配哪些环境变量，容易漏配导致启动失败。',
    action: '补一份 .env.example，列出所有需要的变量名（不要填真实值）。',
  },
  'MAT-CFG-03': {
    title: '代码里疑似硬编码了 API Key 或密码',
    risk: '密钥一旦提交进代码仓库，任何能看到代码的人都能拿去用。',
    action: '把密钥移到环境变量或配置中心，轮换已泄露的密钥，并确认 .env 在忽略列表里。',
  },
  'MAT-CFG-04': {
    title: '.gitignore 缺失或忽略项不全',
    risk: '构建产物（dist/build）、依赖目录（node_modules）、缓存和本地 .env / 密钥文件可能被一起提交进仓库，既把敏感信息带出去，也让仓库越滚越大。',
    action: '在项目根目录创建或补全 .gitignore：至少忽略 .env、node_modules/、__pycache__/，以及 dist/、build/、*.log、.cache/ 等构建产物和缓存。',
  },
  'MAT-ERR-01': {
    title: '没有全局异常处理',
    risk: '未捕获的异常会让请求直接报 500 或进程崩溃，用户看到原始错误信息。',
    action: '添加全局异常处理器，统一捕获未处理异常并返回友好错误。',
  },
  'MAT-DEP-01': {
    title: '依赖声明缺失，别人不知道怎么装依赖',
    risk: '换台电脑或换个人接手时依赖装不起来，项目直接跑不起来。',
    action: '创建 package.json 并在 dependencies / devDependencies 中声明用到的库（Python 用 requirements.txt）。',
  },
  'MAT-DEP-02': {
    title: '没有锁定依赖版本（缺 lock 文件）',
    risk: '不同时间、不同机器装到的依赖版本可能不一样，构建结果时好时坏。',
    action: '提交 package-lock.json / pnpm-lock.yaml 等 lock 文件，锁定依赖版本保证构建可复现。',
  },
  'MAT-QLY-01': {
    title: '没有类型检查（TypeScript / mypy）',
    risk: '类型写错要等到运行时才暴露，重构时容易改错参数。',
    action: '引入 TypeScript 并开启 strict（Python 用 mypy），先在核心模块启用。',
  },
  'MAT-QLY-02': {
    title: '没有统一的代码格式化工具',
    risk: '每个人代码风格不同，改动 diff 里混入大量格式变化，review 很难看清真正改了什么。',
    action: '引入 prettier 或 biome（Python 用 ruff），提交前统一格式化。',
  },
  'MAT-QLY-03': {
    title: '没有提交前自动检查钩子',
    risk: '格式或类型问题到提交后才被发现，甚至直接带进主干。',
    action: '配置 pre-commit（JS 可用 husky + lint-staged），提交前自动跑格式化和检查。',
  },
  'MAT-DOC-01': {
    title: '缺少 README（项目说明与上手文档）',
    risk: '新人拿到项目不知道这是什么、怎么装依赖、怎么运行；没有运行说明，上手和交接只能靠口头问人。',
    action: '写一份 README.md：项目简介、安装步骤、启动/运行命令、常用脚本和配置说明。',
  },
  'MAT-DOC-02': {
    title: 'API 文档未确认可用',
    risk: '调用方不知道接口怎么用，只能翻代码猜。',
    action: '确认 /docs 等接口文档可访问，并随接口变更保持更新。',
  },
})

/**
 * 按类别兜底：规则 ID 未收录时，至少说清「这是哪一类检查、影响是什么、建议怎么处理」。
 * 不写比喻，不套用「密钥 / 隐患」类通用类比。
 */
const CATEGORY_PLAYBOOK = Object.freeze({
  security: {
    name: '安全',
    risk: '被利用后可能丢数据、被篡改，甚至影响真实用户。',
    action: '对着标出的位置修掉这个入口：校验并限制外部输入，再补一条测试防止回归。',
  },
  config: {
    name: '配置',
    risk: '配置缺失或不当，会让项目在不同环境表现不一致，或让不该进仓库的文件被带进去。',
    action: '按提示补齐或整理对应配置项，并在本机重新验证一遍启动流程。',
  },
  deps: {
    name: '依赖',
    risk: '依赖声明不完整时，换台电脑或换个人接手会装不上依赖，项目直接跑不起来。',
    action: '补齐依赖清单并锁定版本，在干净环境里照清单装一遍验证。',
  },
  cicd: {
    name: '自动化流程',
    risk: '改动缺少自动验证，问题容易漏到用户手里。',
    action: '接入最简的自动检查流程，至少让每次提交自动跑测试。',
  },
  monitoring: {
    name: '监控',
    risk: '线上异常无法定位，排查时间长、影响面大。',
    action: '补上基础日志和错误记录，关键操作留痕。',
  },
  testing: {
    name: '测试',
    risk: '没有测试兜底，改一处可能悄悄弄坏另一处。',
    action: '先为核心流程补几条自动化测试。',
  },
  quality: {
    name: '代码质量',
    risk: '缺少统一规范，维护成本会随人数上升。',
    action: '引入基础格式化 / 检查工具，并在提交前自动运行。',
  },
  doc_coverage: {
    name: '文档',
    risk: '文档缺失会让新人上手和交接变慢。',
    action: '先补核心模块的说明和运行步骤。',
  },
  docs: {
    name: '文档',
    risk: '文档缺失会让新人上手和交接变慢。',
    action: '先补核心模块的说明和运行步骤。',
  },
  tool_misuse: {
    name: '工具使用',
    risk: '对工具或外部输入的约束不足，可能被诱导执行危险操作。',
    action: '按标出的位置收紧输入校验和权限，确认外部输入不会直接进入危险调用。',
  },
  error_handling: {
    name: '异常处理',
    risk: '异常没有被统一捕获，可能直接暴露错误甚至中断服务。',
    action: '补上全局异常处理，并把关键错误写入日志。',
  },
})

/** 兜底不带任何固定比喻：具体文案由 describeFinding 按规则 ID / 类别 / 证据拼出。 */
const DEFAULT_PLAYBOOK = Object.freeze({ title: '', risk: '', action: '' })

const SEVERITY_DECIDE = new Set(['critical', 'blocker', 'high'])
const SEVERITY_IGNORE = new Set(['info', 'low'])
const KIND_IGNORE = new Set(['suggestion', 'advice'])

/** @param {unknown} value @returns {string} 去空白后的字符串，否则空串 */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** 去掉标题里的 [RULE-ID] 前缀与 - warn / - fail 尾巴，得到可读短标签。 */
function labelOf(title) {
  let text = asText(title)
  text = text.replace(/^\s*\[[A-Za-z0-9][A-Za-z0-9-]*\]\s*/, '')
  text = text.replace(/\s*-\s*(fail|warn|pass|ok|info)\s*$/i, '')
  return text.trim()
}

/**
 * 方括号规则号的形态：`[MAT-CFG-04]` / `[AGENT-SEC-36]` / `[AGENT-SEC-PT]` / `[SIMP-01]`。
 * 只认「大写字母数字段 + 连字符」的规则编号——代码证据里的 `params[userId]`、
 * `items[0]`、`src/routes/[id]/page.ts` 不是规则号，必须原样保留。
 */
const BRACKET_RULE_ID = /\[[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+\]/g

/** 输出前抹掉方括号规则号：规则 ID 可以给，但不要以 [RULE-ID] 的原始形态残留。 */
function plainText(value) {
  return asText(value).replace(BRACKET_RULE_ID, (token) => token.slice(1, -1))
}

/** 保证以句号结尾，避免一段话悬空。 */
function ensureStop(text) {
  const value = asText(text)
  if (!value) return ''
  return /[。！？.!?]$/.test(value) ? value : `${value}。`
}

/** 去掉句尾标点：拼进「；风险：…；建议动作：…。」时避免出现「。；」。 */
function trimStop(text) {
  return asText(text).replace(/[。！？.!?]+$/, '')
}

/** 「项目没有 docs/ 目录」这类集成检查项：是建议，不是缺陷。 */
function isKnownSuggestion(finding) {
  const text = `${asText(finding.title)} ${asText(finding.detail)}`
  return /没有\s*docs\s*\/?\s*目录|docs\s*\/\s*目录/.test(text) && finding.tool === 'integ'
}

/**
 * 误报匹配器的形状（由 `fp-store.js` 的 createFpMatcher 提供）。
 * 只约束用到的方法，tech-plain 不 import fp-store，避免把读盘塞进渲染器。
 *
 * @typedef {{
 *   match: (finding: any) => any | null,
 *   expiredMatch: (finding: any) => any | null,
 *   expired?: any[],
 * }} FpMatcher
 */

/** @param {unknown} matcher @returns {FpMatcher | null} */
function asMatcher(matcher) {
  return matcher !== null && typeof matcher === 'object' && typeof matcher.match === 'function'
    ? /** @type {FpMatcher} */ (matcher)
    : null
}

/** 该条是否被生效的误报条目覆盖（项目登记优先，种子兜底）。 */
function matchedFpEntry(finding, matcher) {
  const fp = asMatcher(matcher)
  if (fp === null) return null
  try {
    return fp.match(finding) ?? null
  } catch {
    // 匹配器内部读源码失败只会返回 null；真抛错时宁可不抑制。
    return null
  }
}

/** 该条是否命中一条**已过期**的登记（只标注、不过滤）。 */
function matchedExpiredEntry(finding, matcher) {
  const fp = asMatcher(matcher)
  if (fp === null || typeof fp.expiredMatch !== 'function') return null
  try {
    return fp.expiredMatch(finding) ?? null
  } catch {
    return null
  }
}

/** 该条是否应被扔进「不用你管」。 */
function isIgnorable(finding, matcher = null) {
  // 与 findingRuleId 同一口径：标题方括号优先，其次结构化 rule 字段。
  const ruleId = findingRuleId(finding)
  if (isKnownFalsePositiveRule(ruleId)) return true
  if (matchedFpEntry(finding, matcher) !== null) return true
  if (isKnownSuggestion(finding)) return true
  if (SEVERITY_IGNORE.has(asText(finding.severity))) return true
  if (KIND_IGNORE.has(asText(finding.kind))) return true
  return false
}

/**
 * 把 findings 分成「要不要你管」三类。
 *
 * 分流口径（按严重度与类别）：
 * - high / critical / blocker 且非误报 → mustDecide（要人拍板 / 按判定处理）；
 * - medium 及残余非误报项 → discuss（可行动项，可商量着办）；
 * - info / low、kind=suggestion/advice、已知误报、docs 目录提示 → ignore（纯建议 / 告知项，不用管）。
 * 同一条 finding 只会进一个桶，绝不重复出现在「不用你管」和正文里。
 *
 * @param {Array<Record<string, unknown>>} findings
 * @param {FpMatcher | null} [matcher] 项目误报登记表；不传则只用发布物种子
 * @returns {{ mustDecide: object[], discuss: object[], ignore: object[], expired: object[], stats: { total: number, ignoreCount: number, mustDecideCount: number, discussCount: number, filteredRatio: number, expiredCount: number } }}
 */
export function classifyFindings(findings, matcher = null) {
  const list = Array.isArray(findings) ? findings.filter((item) => item && typeof item === 'object') : []

  const mustDecide = []
  const discuss = []
  const ignore = []
  const expired = []

  for (const finding of list) {
    if (isIgnorable(finding, matcher)) {
      ignore.push(finding)
      continue
    }
    // 过期登记不参与过滤：条目照常列出，只加「等你复核」的标注。
    if (matchedExpiredEntry(finding, matcher) !== null) expired.push(finding)
    const severity = asText(finding.severity)
    if (SEVERITY_DECIDE.has(severity)) {
      mustDecide.push(finding)
    } else {
      // medium 以及任何未明确归类的残余，都放进「可以商量」。
      discuss.push(finding)
    }
  }

  const total = list.length
  const stats = {
    total,
    ignoreCount: ignore.length,
    mustDecideCount: mustDecide.length,
    discussCount: discuss.length,
    filteredRatio: total === 0 ? 0 : Math.round((ignore.length / total) * 100) / 100,
    expiredCount: expired.length,
  }

  return { mustDecide, discuss, ignore, expired, stats }
}

/**
 * 由三分类结果算出「唯一口径」的计数。
 *
 * 为什么要把这堆数字收在一个函数里：同一份审计数据以前被数了三遍，
 * 解法各不相同——侧栏那句结论数的是内核原始分级（high / medium / low，
 * 含已核实误报），报告的标题段数的是逐条降噪后的三分类。于是同一份
 * 20 条数据，侧栏说「4 件误报 + 15 件不急」（加起来 19，少了一条低危），
 * 而报告说「15 条不用管 + 5 条要关注」（加起来 20）。更糟的是两个「15」
 * 不是同一批：侧栏的 15 条不含那 4 条误报，报告的 15 条含 4 条误报。
 * 用户没法判断哪句可信，只会认为这套检查在瞎报。
 *
 * 不变量：total === ignore + attention，且 ignore === falsePositive + suggestion。
 * 任何一处报数字都必须走这个函数，相加必须等于总数，不再允许各算一套。
 *
 * @param {object[]} mustDecide
 * @param {object[]} discuss
 * @param {object[]} ignore
 * @param {FpMatcher | null} [matcher]
 */
function tallyOf(mustDecide, discuss, ignore, matcher = null) {
  let falsePositive = 0
  for (const finding of ignore) {
    const ruleId = findingRuleId(finding)
    if (isKnownFalsePositiveRule(ruleId) || matchedFpEntry(finding, matcher) !== null) {
      falsePositive += 1
    }
  }
  return {
    total: mustDecide.length + discuss.length + ignore.length,
    // 「不用你管」= 误报 + 建议项（如「建议加装」类检查、info/low 之类的告知项）
    ignore: ignore.length,
    // 「要你关注」= 需要拍板 + 可以商量
    attention: mustDecide.length + discuss.length,
    mustDecide: mustDecide.length,
    discuss: discuss.length,
    falsePositive,
    suggestion: ignore.length - falsePositive,
  }
}

/**
 * 对外暴露的统一计数口：侧栏、报告、明细都从这里取数。
 * @param {Array<Record<string, unknown>>} findings
 * @param {FpMatcher | null} [matcher]
 * @returns {{ total: number, ignore: number, attention: number, mustDecide: number, discuss: number, falsePositive: number, suggestion: number }}
 */
export function auditTally(findings, matcher = null) {
  const { mustDecide, discuss, ignore } = classifyFindings(findings, matcher)
  return tallyOf(mustDecide, discuss, ignore, matcher)
}

/** @param {unknown} value @returns {boolean} 非负整数 */
function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && Math.trunc(value) === value
}

/**
 * 侧栏「常驻审计」那一行的人话结论。
 *
 * 和报告标题段共用 auditTally 的数，所以两处永远是同一个口径：
 * 「不用管 + 要关注 = 全部」，任何一处相加都对得上总数。
 *
 * 传进来的计数对不上（ignore + attention ≠ total）时返回空串，
 * 由调用方退回原结论——宁可不说话，也不报一组合不拢的数。
 *
 * @param {{ total?: unknown, ignore?: unknown, attention?: unknown, falsePositive?: unknown }} tally
 * @returns {string} 不超过 60 字；拿不到可信计数时为空串
 */
export function auditOneLine(tally, askHuman = true) {
  if (tally === null || typeof tally !== 'object') return ''
  const { total, ignore, attention, falsePositive } = tally
  if (!isCount(total) || !isCount(ignore) || !isCount(attention)) return ''
  if (ignore + attention !== total) return ''
  if (!isCount(falsePositive) || falsePositive > ignore) return ''

  if (total === 0) return '这次没发现问题'
  if (attention === 0) return `${total} 条查完了：${ignore} 条是误报或建议，没有要你动手的`
  // auto：不问人。原来这里写「N 条要你拿主意。想看那 N 条吗？」——
  // 侧栏和注入都带着这句话进模型上下文，模型读到的信号是「有人在等我决定」，
  // 于是它去调 ask_user_question 问「先办哪件」。而人根本没打算决定。
  if (!askHuman) {
    return `${total} 条里 ${ignore} 条不用管，${attention} 条我按判定处理（明细在报告里）`
  }
  if (ignore === 0) return `${total} 条都要你拿主意，去报告里看是哪几件`
  const fp = falsePositive > 0 ? `（其中误报 ${falsePositive} 条）` : ''
  return `${total} 条里 ${ignore} 条不用你管${fp}，${attention} 条要你拿主意。想看那 ${attention} 条吗？`
}

/** 误报 + 建议的拆解：让「15 条不用你管」自己能对上 4 + 11。 */
function ignoreBreakdown(tally) {
  const parts = []
  if (tally.falsePositive > 0) parts.push(`误报 ${tally.falsePositive}`)
  if (tally.suggestion > 0) parts.push(`建议 ${tally.suggestion}`)
  return parts.length > 0 ? `（${parts.join(' + ')}）` : ''
}

/** finding 的规则 ID：优先标题方括号，其次结构化 rule 字段。 */
function findingRuleId(finding) {
  const fromTitle = ruleIdOfTitle(finding?.title)
  if (fromTitle) return fromTitle
  const fromField = asText(finding?.rule).toUpperCase()
  return fromField
}

/** 选出一条 finding 的剧本（规则 → 类别 → 空兜底，由 describeFinding 按证据补齐）。 */
function playbookOf(finding) {
  const ruleId = findingRuleId(finding)
  if (ruleId && Object.prototype.hasOwnProperty.call(RULE_PLAYBOOK, ruleId)) {
    return RULE_PLAYBOOK[ruleId]
  }
  const category = asText(finding.category)
  if (category && Object.prototype.hasOwnProperty.call(CATEGORY_PLAYBOOK, category)) {
    return CATEGORY_PLAYBOOK[category]
  }
  return DEFAULT_PLAYBOOK
}

/** 人话标题：优先用剧本标题，否则用去掉编号的可读标题。 */
function humanTitleOf(finding) {
  const playbook = playbookOf(finding)
  if (playbook.title) return playbook.title
  const label = labelOf(finding.title)
  return label || '一处需要注意的问题'
}

/** finding 的证据位置（文件:行号），拿不到就返回空串。 */
function locationOf(finding) {
  const file = plainText(asText(finding.file_path) || asText(finding.file) || asText(finding.path))
  const rawLine = Number(finding.line ?? finding.line_number ?? 0)
  const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0
  if (file && line > 0) return `${file}:${line}`
  if (file) return file
  return ''
}

/**
 * 把一条 finding 拆成「标题 / 规则号 / 实际触发 / 风险 / 动作」。
 * 原则：有具体证据用证据；有规则剧本用剧本；两者都没有时按规则 ID / 类别 / 标题
 * 给中性、针对这一条的说明，绝不套用固定比喻或「隐患」万能句。
 */
function describeFinding(finding) {
  const ruleId = findingRuleId(finding)
  const category = asText(finding.category)
  const ruleBook = ruleId && Object.prototype.hasOwnProperty.call(RULE_PLAYBOOK, ruleId)
    ? RULE_PLAYBOOK[ruleId]
    : null
  const categoryBook = !ruleBook && category && Object.prototype.hasOwnProperty.call(CATEGORY_PLAYBOOK, category)
    ? CATEGORY_PLAYBOOK[category]
    : null
  const rawLabel = labelOf(finding.title) || '一处需要注意的问题'
  const title = ruleBook?.title || rawLabel
  const detail = plainText(finding.detail)
  const suggestion = plainText(finding.suggestion)

  let risk = ruleBook?.risk || ''
  if (!risk && categoryBook) {
    // 带上这一条自己的标题：同类别多条问题时，每一句都能对上具体项，不是复读通用句。
    risk = `「${rawLabel}」属于${categoryBook.name}类问题：${categoryBook.risk}`
  }
  if (!risk) {
    risk = detail
      ? `检查实际发现：${detail}`
      : `规则 ${ruleId || '（未编号）'} 在「${rawLabel}」这项检查上未通过；具体影响需结合标出的位置确认。`
  }

  const rawAction = suggestion
    || ruleBook?.action
    || categoryBook?.action
    || `按规则 ${ruleId || '提示'} 核对「${rawLabel}」标出的位置，确认后修正。`

  return {
    title,
    rawLabel,
    ruleId,
    risk: ensureStop(risk),
    action: ensureStop(rawAction),
    detail,
    suggestion,
  }
}

/**
 * 安全/凭据类的 matu 检查规则：硬编码密钥是缺陷，不是「可排期的工程化补强」。
 * 内核 matu 规则里只有 MAT-CFG-03 做密钥/凭据扫描（project_maturity_checker.py）。
 */
const SECURITY_DEFECT_RULES = new Set(['MAT-CFG-03'])

/** 这条 finding 是否属于安全/凭据类缺陷（独立成问题块，不并进补强清单）。 */
function isSecurityDefect(finding) {
  if (SECURITY_DEFECT_RULES.has(findingRuleId(finding))) return true
  const category = asText(finding?.category)
  return category === 'security' || category === 'credentials'
}

/** 业务上属于「工程化成熟度检查」的 finding：在正文里收敛成简短清单，不逐条展开。 */
function isMatuFinding(finding) {
  // 安全/凭据类 matu 检查（如 MAT-CFG-03 硬编码密钥）不算补强清单项：按问题逐条展开。
  if (SECURITY_DEFECT_RULES.has(findingRuleId(finding))) return false
  if (asText(finding.tool) === 'matu') return true
  return findingRuleId(finding).startsWith('MAT-')
}

/** 渲染一条需要动手的问题：定位 / 实际触发 / 风险 / 建议动作，不套三问与二选一。 */
function renderFindingBlock(finding, index, matcher = null) {
  const info = describeFinding(finding)
  const lines = []
  lines.push(`### 问题 ${index}：${info.title}`)
  lines.push('')
  const meta = []
  if (info.ruleId) meta.push(`规则 ${info.ruleId}`)
  const loc = locationOf(finding)
  if (loc) meta.push(`位置 \`${loc}\``)
  // 结论—证据成对（6.6.36）：调用方在生成报告时把证据指针挂在 finding.claimEvidence
  // 上（有文件=对象，无文件=null，未计算=字段不存在）。渲染器只读不算，保持纯函数。
  // 没有 claimEvidence 字段（旧调用方/纯文本测试）时输出与之前逐字一致。
  const claimEvidence = Object.prototype.hasOwnProperty.call(finding, 'claimEvidence')
    ? finding.claimEvidence
    : undefined
  if (claimEvidence !== null && claimEvidence !== undefined && typeof claimEvidence === 'object') {
    meta.push(`证据 ${evidenceTag(claimEvidence)}`)
  }
  const count = Number(finding.count)
  if (Number.isFinite(count) && count > 1) meta.push(`共 ${Math.trunc(count)} 处`)
  if (meta.length > 0) lines.push(`- **定位**：${meta.join(' · ')}`)
  if (claimEvidence === null) {
    // 口径统一走 claim-evidence 的 unlocatedNote（不再硬编码同一句话）。
    lines.push(`- **证据**：${unlocatedNote(finding)}`)
  }
  // 怎么验（6.7.2 / astra-playbook）：按规则族给一句「修完拿什么输入去试」；
  // 未归类不出行；措辞是「建议验证、未执行」，不冒充已验证。
  const verifyHint = verifyHintFor(info.ruleId)
  if (verifyHint.length > 0) lines.push(`- **怎么验（建议验证，未执行）**：${verifyHint}`)
  if (info.detail) lines.push(`- **实际触发**：${ensureStop(info.detail)}`)
  lines.push(`- **风险**：${info.risk}`)
  lines.push(`- **建议动作**：${info.action}`)
  const expiredEntry = matchedExpiredEntry(finding, matcher)
  if (expiredEntry !== null) {
    const sourceNote = asText(expiredEntry.source) === 'agent-authorized' ? '（来源：AI 获用户授权登记）' : ''
    lines.push(
      `- **为什么还列出来？** 这处曾被登记为误报（\`${expiredEntry.id ?? '?'}\`）${sourceNote}，`
      + '但登记已过期，等你复核；本次仍按问题列出，没有按误报过滤。',
    )
  }
  return lines.join('\n')
}

/**
 * 把多条 matu 工程化建议收敛成简短清单：同一规则合并成一行，
 * 只给「实际触发 / 风险 / 建议动作」，不写三问，不写二选一。
 */
function renderMatuChecklist(findings, matcher = null) {
  /** @type {Map<string, { info: ReturnType<typeof describeFinding>, details: string[], locations: string[], count: number, expired: string[] }>} */
  const groups = new Map()
  for (const finding of findings) {
    const info = describeFinding(finding)
    const key = info.ruleId || info.rawLabel
    if (!groups.has(key)) {
      groups.set(key, { info, details: [], locations: [], count: 0, expired: [] })
    }
    const group = groups.get(key)
    group.count += 1
    if (info.detail && !group.details.includes(info.detail)) group.details.push(info.detail)
    const loc = locationOf(finding)
    if (loc && !group.locations.includes(loc)) group.locations.push(loc)
    // 过期误报登记只标注、不过滤：清单合并显示也不能把这条标注弄丢。
    const expiredEntry = matchedExpiredEntry(finding, matcher)
    if (expiredEntry !== null) {
      const id = String(expiredEntry.id ?? '?')
      if (!group.expired.includes(id)) group.expired.push(id)
    }
  }

  const lines = []
  for (const group of groups.values()) {
    const { info } = group
    const name = info.title || info.rawLabel
    const head = info.ruleId
      ? `**${name}**（规则 ${info.ruleId}${group.count > 1 ? `，${group.count} 条` : ''}）`
      : `**${name}**`
    const parts = []
    if (group.locations.length > 0) parts.push(`位置：${group.locations.join('、')}`)
    if (group.details.length > 0) parts.push(`实际触发：${group.details.map(trimStop).join('；')}`)
    parts.push(`风险：${trimStop(info.risk)}`)
    parts.push(`建议动作：${trimStop(info.action)}`)
    if (group.expired.length > 0) {
      parts.push(`过期误报登记：${group.expired.map(id => `\`${id}\``).join('、')}（登记已过期，等你复核；本次仍按问题列出，没有按误报过滤）`)
    }
    lines.push(`- ${head}：${parts.join('；')}。`)
  }
  return lines.join('\n')
}

/** 渲染「先说不用你管的」段：误报说清原因；纯建议/告知项收敛成简短清单。 */
function renderIgnoreSection(ignore, matcher = null) {
  const lines = ['## 先说不用你管的', '']
  if (ignore.length === 0) {
    lines.push('- 这次没有被判定为误报或建议的条目。')
    return lines.join('\n')
  }

  // 误报按「条目 + 规则」分组；其余建议项按规则合并成简短清单（同一条只列一次）。
  const fpGroups = new Map()
  const noticeGroups = new Map()
  let noticeTotal = 0
  for (const finding of ignore) {
    const ruleId = findingRuleId(finding)
    const entry = matchedFpEntry(finding, matcher)
    if (isKnownFalsePositiveRule(ruleId) || entry !== null) {
      const label = FP_LABELS[ruleId] || labelOf(finding.title) || entry?.rule_id || ruleId
      const reason = asText(entry?.reason) || KNOWN_FALSE_POSITIVES[ruleId] || '已登记为误报。'
      const key = entry !== null ? String(entry.id ?? label) : `seed:${ruleId}`
      // 来源标注：AI 获用户授权登记的条目要与人工登记区分开（其余来源保持原样不加后缀）。
      const source = asText(entry?.source) === 'agent-authorized' ? 'AI 获用户授权登记' : ''
      if (!fpGroups.has(key)) fpGroups.set(key, { count: 0, reason, label, source })
      fpGroups.get(key).count += 1
    } else {
      noticeTotal += 1
      const info = describeFinding(finding)
      const key = info.ruleId || info.rawLabel
      if (!noticeGroups.has(key)) {
        noticeGroups.set(key, { info, detail: '', suggestion: '', count: 0 })
      }
      const group = noticeGroups.get(key)
      group.count += 1
      if (!group.detail && info.detail) group.detail = info.detail
      if (!group.suggestion && info.suggestion) group.suggestion = info.suggestion
    }
  }

  for (const group of fpGroups.values()) {
    const sourceNote = group.source.length > 0 ? `（来源：${group.source}）` : ''
    lines.push(`- 误报「${group.label}」${group.count} 条：${group.reason}${sourceNote}`)
  }

  if (noticeTotal > 0) {
    lines.push(
      `- 以下 ${noticeTotal} 条是**纯建议 / 告知项**（info 级或工程完善建议，不改也能正常运行，想完善时再排期）：`,
    )
    for (const group of noticeGroups.values()) {
      const { info } = group
      const ruleTag = info.ruleId ? `（规则 ${info.ruleId}）` : ''
      const repeat = group.count > 1 ? ` ×${group.count}` : ''
      const detail = group.detail ? `：${trimStop(group.detail)}` : ''
      const suggestion = group.suggestion ? `；建议：${trimStop(group.suggestion)}` : ''
      lines.push(`  - 「${info.rawLabel}」${ruleTag}${repeat}${detail}${suggestion}`)
    }
  }

  return lines.join('\n')
}

/** 渲染需要用户行动的两段。 */
function renderActionSections(mustDecide, discuss, askHuman = true, matcher = null) {
  const blocks = []
  let index = 0

  // 这里的条数就是架构汇报「需要你拍板」用的那个数：两边都来自
  // classifyFindings 的 mustDecide，谁要改判据只能改那一处，不能各写一套。
  // auto 下不能写「需要你拍板」：报告没有确认按钮，这句话只会在 AI 的上下文里
  // 变成「有人欠我一批决定」，于是它去问人。改说「我按判定要处理的」。
  const heading = askHuman ? '需要你拍板的' : '我按判定要处理的'
  blocks.push(`## ${heading}（${mustDecide.length} 条）`)
  blocks.push('')
  if (mustDecide.length === 0) {
    blocks.push(askHuman ? '这次没有需要你拍板的事。' : '这次没有需要你决定的事。')
    blocks.push('')
  } else {
    for (const finding of mustDecide) {
      index += 1
      blocks.push(renderFindingBlock(finding, index, matcher))
      blocks.push('')
    }
  }

  blocks.push(`## 可以商量着办的（${discuss.length} 条）`)
  blocks.push('')
  if (discuss.length === 0) {
    blocks.push('这次没有需要商量的事。')
    blocks.push('')
  } else {
    // 非 matu 的可行动项逐条给「定位 / 实际触发 / 风险 / 建议动作」。
    const actionable = discuss.filter((finding) => !isMatuFinding(finding))
    // matu 工程化成熟度项收敛成一份简短清单，不占「问题 2…9」的篇幅。
    const matu = discuss.filter((finding) => isMatuFinding(finding))
    for (const finding of actionable) {
      index += 1
      blocks.push(renderFindingBlock(finding, index, matcher))
      blocks.push('')
    }
    if (matu.length > 0) {
      blocks.push('### 工程化补强清单（按项给做法，可排期逐条补）')
      blocks.push('')
      blocks.push(renderMatuChecklist(matu, matcher))
      blocks.push('')
    }
  }

  return blocks.join('\n').replace(/\n+$/, '')
}

/**
 * 渲染「如果只做一件事」。
 *
 * 候选顺序：需要拍板的项 → 可商量项里的普通问题（非 matu 工程化补强、非安全/凭据类缺陷）
 * → 其余非 matu 项 → 可商量项第一项。安全/凭据类缺陷（如硬编码密钥）照常作为问题列出，
 * 但只要还有普通问题，就不把它当成「顺手只做这一件」；可商量项里只剩它时仍如实输出。
 */
function renderOneThing(mustDecide, discuss) {
  const ordinary = discuss.find((finding) => !isMatuFinding(finding) && !isSecurityDefect(finding))
  const nonMatu = discuss.find((finding) => !isMatuFinding(finding))
  const first = mustDecide[0] || ordinary || nonMatu || discuss[0]
  if (!first) return '## 如果只做一件事\n\n这次没有必须动手的事，保持现状即可。'

  const info = describeFinding(first)
  const action = info.action.replace(/[。.!！]+$/, '')
  return `## 如果只做一件事\n\n先把「${info.title}」处理掉：${action}。`
}

/**
 * 把 findings 渲染成给非技术同学看的 Markdown 报告。
 *
 * @param {Array<Record<string, unknown>>} findings
 * @param {{ scannedFiles?: number, totalFiles?: number, scanTime?: string, fpStoreError?: string }} [meta]
 * @param {boolean} [askHuman]
 * @param {FpMatcher | null} [matcher] 项目误报登记表（不传则只用发布物种子）
 * @returns {string} Markdown 字符串
 */
export function renderTechReport(findings, meta = {}, askHuman = true, matcher = null) {
  const { mustDecide, discuss, ignore } = classifyFindings(findings, matcher)
  // 标题段的每个数字都从同一份计数取：不用管 + 要关注 = 发现总数，
  // 并且把「不用管」拆成误报 / 建议，读者自己相加也能对上。
  const tally = tallyOf(mustDecide, discuss, ignore, matcher)
  const metaObj = meta && typeof meta === 'object' ? meta : {}

  const scanned = Number.isFinite(metaObj.scannedFiles)
    ? metaObj.scannedFiles
    : Number.isFinite(metaObj.totalFiles)
      ? metaObj.totalFiles
      : null

  const head = ['# 技术汇报（给不懂代码的人看）', '']
  const scope = scanned === null
    ? `这次检查完成，发现 ${tally.total} 条。`
    : `这次检查了 ${scanned} 个文件，发现 ${tally.total} 条。`
  head.push(`> ${scope}**其中 ${tally.ignore} 条不用你管**${ignoreBreakdown(tally)}，`)
  head.push(askHuman
    ? `> 真正需要你关注的是 ${tally.attention} 条。`
    // auto：不向人要决定。说「我按判定处理」，并说明依据留在哪。
    : `> 其中 ${tally.attention} 条我按判定处理（依据逐条写在下面）。`)
  // 读不回来就明说，不让它看起来像「本项目没有误报登记」。
  if (asText(metaObj.fpStoreError).length > 0) {
    head.push(`> 误报登记读不回来（${asText(metaObj.fpStoreError)}），本次没有应用任何误报过滤。`)
  }
  const expiredTotal = asMatcher(matcher)?.expired?.length ?? 0
  if (expiredTotal > 0) {
    head.push(`> ${expiredTotal} 条误报登记已过期，等你复核（过期条目只标注、不过滤）。`)
  }

  const parts = [
    head.join('\n'),
    renderIgnoreSection(ignore, matcher),
    renderActionSections(mustDecide, discuss, askHuman, matcher),
    renderOneThing(mustDecide, discuss),
  ]

  return `${parts.join('\n\n')}\n`
}

/**
 * 单条发现的人话标题。
 *
 * 供侧栏下钻等「只显示一行标题」的场合使用：有剧本的规则取剧本标题
 * （「命令注入」→ 更有信息量的说法），没有的至少去掉 [RULE-ID] 前缀，
 * 不让非技术人员面对一串编号。
 *
 * @param {unknown} finding
 * @returns {string}
 */
export function plainTitle(finding) {
  const raw = asText(/** @type {any} */ (finding)?.title ?? /** @type {any} */ (finding)?.detail)
  if (raw.length === 0) return ''
  // 规则号口径与 classifyFindings 一致：标题方括号优先，其次结构化 rule 字段。
  const ruleId = findingRuleId(finding)
  if (ruleId !== '' && Object.prototype.hasOwnProperty.call(RULE_PLAYBOOK, ruleId)) {
    const title = asText(RULE_PLAYBOOK[ruleId]?.title)
    if (title.length > 0) return title
  }
  return raw.replace(/^\s*\[[A-Za-z0-9][A-Za-z0-9-]*\]\s*/, '').replace(/\s*-\s*(warn|fail)\s*$/i, '').trim()
}
