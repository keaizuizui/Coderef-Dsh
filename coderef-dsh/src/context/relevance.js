/**
 * 回合相关性判断：决定 pre-step 是否注入项目上下文（默认 injectMode='auto'）。
 *
 * 背景（实测反馈）：用户只是和 AI 闲聊、讨论别的事时，`coderef-intent`
 * 仍每轮把规则/状态/能力整段注入，过于强化。注入是给“要动代码/做审计”的
 * 回合用的上下文，不是每句闲聊都要背的说明书；守卫仍在工具调用时兜底，
 * 不依赖注入才生效。
 *
 * 判定只看本轮真人用户消息的文本，不看历史会话：同一会话里前一轮在改代码，
 * 这一轮转去讨论别的话题，也应停止注入（用户明确要“讨论”时不能被旧上下文拽回来）。
 * 没有用户消息（测试 / 缺少 messages 的宿主）按旧行为处理（由调用方决定注入），
 * 不因为拿不到文本而误伤。
 */

/** 明确指向项目/代码/治理工作的高信号词（中英文，大小写不敏感）。 */
const PROJECT_SIGNAL = new RegExp([
  // 中文：动作与对象
  '代码', '源码', '项目', '仓库', '文件', '目录', '函数', '模块', '接口', '依赖', '配置',
  '测试', '报错', '错误', '异常', '漏洞', '安全', '审计', '扫描', '检查', '审查', '修复',
  '修改', '重构', '优化', '排查', '调试', '实现', '构建', '部署', '安装', '升级', '提交',
  '合并', '发布', '回滚', '守卫', '白名单', '误报', '规则', '意图', '治理', '画布', '文档',
  // 中文「报告」收窄（6.7.1 / 6.7.3 补「人话报告」）：「今天写了个报告」这类闲聊不算；
  // 「人话报告 / 看报告 / 审计报告 / 报告页」才算
  '人话报告|(?:审计|检查|体检|排查|风险|测试)?报告(?:页|里|中)|看报告|看看报告|看下报告|写报告|出报告',
  '脚本', '命令', '日志', '权限', '补丁', '版本', '插件', '用例', '单元测试', '运行',
  // 中文：界面/前端/开发口语（6.7.1 补：页面白屏 / 按钮样式 / 这块逻辑 之类不该被当成闲聊）
  '页面', '界面', '按钮', '样式', '组件', '路由', '渲染', '白屏', '交互', '表单', '弹窗', '逻辑',
  // 英文：编码/审计常见词（不含 issue：单纯讨论 issue 不算动代码）；6.7.1 补安全词（与 auditRouteLine 对齐）
  '\\b(?:code|repo|repository|file|files|function|module|api|dependenc(?:y|ies)|config|test|tests|bug|error|exception|audit|scan|review|fix|refactor|implement|build|deploy|install|upgrade|commit|merge|release|rollback|guard|whitelist|false positive|rule|intent|governance|canvas|doc|docs|wiki|readme|script|command|log|permission|patch|version|plugin|pull request|lint|diff|git|security|vulnerab\\w*|exploit|injection|xss|csrf|owasp|sast|sandbox)\\b',
  // 明确文件路径/扩展名
  '[A-Za-z0-9_./-]+\\.(?:js|mjs|cjs|ts|tsx|jsx|py|json|md|yml|yaml|sh|css|html)\\b',
].join('|'), 'i')

/** 允许的注入模式。 */
export const INJECT_MODES = Object.freeze(['auto', 'always', 'off'])

/**
 * 判断一条用户消息是否与项目/代码/治理工作相关。
 *
 * @param {unknown} text 最新一条真人用户消息文本
 * @returns {boolean}
 */
export function isProjectRelated(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value.length === 0) return false
  return PROJECT_SIGNAL.test(value)
}

/**
 * 规范化注入模式：未知值回退到 auto（不静默变成 always/off）。
 * @param {unknown} value
 * @returns {'auto'|'always'|'off'}
 */
export function normalizeInjectMode(value) {
  return value === 'always' || value === 'off' ? value : 'auto'
}
