/**
 * 脱敏闸门（6.7.8，收尾包 F；补 spidermap 悬空项「对外产物 fail-closed 脱敏」）。
 *
 * 用途：任何**对外可携带**的产物（如 `scripts/context-bundle.mjs` 的上下文包）在输出/写出前
 * 先过一遍敏感形态检查——命中就拒绝输出（fail-closed），而不是「先漏出去再说」。
 * 这里是确定性纯函数（正则扫描，不联网、不看时钟、不读盘），只回答两件事：
 *   1. `findSensitive(text)`：命中了哪几类（类型名列表，去重、固定顺序）；
 *   2. `redactText(text)`：把命中片段打码成 `[REDACTED:<type>]`（给需要「脱敏后再用」的
 *      调用方；对外闸门本身走的是 fail-closed：命中即拒绝，不做静默打码放行）。
 *
 * 覆盖的形态（最小集，宁可只报确定形态也不误伤正常数据）：
 *   - `private_key`：PEM 私钥块头 `-----BEGIN … PRIVATE KEY-----`（含 RSA/EC/OPENSSH/PGP BLOCK）；
 *   - `sk_token`：`sk-` 前缀的 API 令牌（OpenAI 一类，`sk-` 后至少 4 个 token 字符）；
 *   - `github_token`：`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` 前缀的 GitHub 令牌；
 *   - `aws_access_key`：`AKIA`/`ASIA` 前缀的 AWS Access Key ID；
 *   - `bearer_token`：`Bearer <token>`（token ≥ 8 个字符）；
 *   - `windows_user_path`：带用户名的绝对 Windows 路径 `C:\Users\<name>`（正/反斜杠、多斜杠都算）。
 *
 * 未覆盖（如实说明）：通用高熵字符串、中文姓名/手机号/邮箱、Unix `/home/<name>` 路径等——
 * 误伤正常 bundle 的代价比漏报最小集更高，先只钉住上面这几类确定形态。
 */

/** 敏感形态表（顺序 = `findSensitive` 返回顺序；也决定 `redactText` 的替换顺序）。 */
const SENSITIVE_PATTERNS = [
  {
    type: 'private_key',
    pattern: String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----`,
    flags: 'g',
  },
  {
    type: 'bearer_token',
    pattern: String.raw`\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}`,
    flags: 'g',
  },
  {
    type: 'github_token',
    pattern: String.raw`\bgh[pousr]_[A-Za-z0-9]{16,}\b`,
    flags: 'g',
  },
  {
    type: 'sk_token',
    pattern: String.raw`\bsk-[A-Za-z0-9_-]{4,}`,
    flags: 'g',
  },
  {
    type: 'aws_access_key',
    pattern: String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b`,
    flags: 'g',
  },
  {
    type: 'windows_user_path',
    pattern: String.raw`[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|\u0000-\u001f]+`,
    flags: 'gi',
  },
]

/** 每次新建正则实例（避免共享 lastIndex 的状态串扰；模块保持纯函数）。 */
function freshRe(entry) {
  return new RegExp(entry.pattern, entry.flags)
}

/**
 * 找出文本里命中的敏感形态类型（去重，按固定顺序）。
 * 非字符串/空串 → `[]`。
 * @param {unknown} text
 * @returns {string[]}
 */
export function findSensitive(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const hits = []
  for (const entry of SENSITIVE_PATTERNS) {
    if (freshRe(entry).test(text)) hits.push(entry.type)
  }
  return hits
}

/**
 * 把文本里命中的敏感片段打码成 `[REDACTED:<type>]`。
 * 非字符串原样返回（不抛）。
 * @param {unknown} text
 * @returns {unknown}
 */
export function redactText(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text
  for (const entry of SENSITIVE_PATTERNS) {
    out = out.replace(freshRe(entry), `[REDACTED:${entry.type}]`)
  }
  return out
}
