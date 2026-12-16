/**
 * R1：目标架构读取层（L1）。
 *
 * 画布的「板 / 业务动作 / 交接 / 判断条件」只能来自人写的 `.coderef/target_arch.json`；
 * 代码只能给锚点与状态。本模块只做三件事：
 *   1. 按固定路径读这份文件（读不到 ≠ 架构为空，用 mode 区分）；
 *   2. 用与 `core/target_arch_schema.py` 同名的字段做结构校验（不把校验逻辑
 *      搬回 Python，也不放宽内核的必填口径）；
 *   3. 把「没有 L1」与「L1 不合法」分成两种 mode，让上层能如实说清是哪一种。
 *
 * 三种 mode：
 *   declared  — 文件存在且结构合法，人写的业务口径可用；
 *   heuristic — 文件不存在（或项目里根本没有 `.coderef/`），只能用启发式补板；
 *   invalid   — 文件存在但结构不合法：**拒绝出图**并给逐条原因，不静默降级。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 目标架构相对项目根的固定位置（与内核 `coderef_target_arch_get` 一致）。 */
export const TARGET_ARCH_SEGMENTS = ['.coderef', 'target_arch.json']

/** 内核 schema 的必填键（`core/target_arch_schema.py:22-34`）。 */
const REQUIRED_TOP_KEYS = ['version', 'tech_roles']
const REQUIRED_ROLE_KEYS = ['id', 'name', 'target_modules']
const REQUIRED_FLOW_KEYS = ['id', 'name', 'steps']
const REQUIRED_STEP_KEYS = ['id', 'name']
const REQUIRED_CONSTRAINT_KEYS = ['from', 'to', 'rule']
const STEP_KINDS = ['phase', 'step', '']
const BRANCH_TYPES = ['loop', 'if', 'fallback']
const SUPPORTED_RULES = ['no_dependency']

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isStringList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
}

/**
 * 校验一份目标架构。字段名与内核 schema 一致，错误文案与内核同口径（结构性、可定位）。
 * @param {any} arch
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTargetArch(arch) {
  /** @type {string[]} */
  const errors = []
  if (!isObject(arch)) return { ok: false, errors: ['目标架构必须是 JSON 对象'] }

  for (const key of REQUIRED_TOP_KEYS) {
    if (!(key in arch)) errors.push(`缺少顶层必填键: ${key}`)
  }
  if ('version' in arch && !isNonEmptyString(arch.version)) errors.push('version 必须是非空字符串')

  // ── tech_roles ───────────────────────────────────────────────────────────
  const roles = arch.tech_roles ?? []
  if (!Array.isArray(roles)) errors.push('tech_roles 必须是数组')
  const roleIds = new Set()
  const roleList = Array.isArray(roles) ? roles : []
  roleList.forEach((role, i) => {
    if (!isObject(role)) {
      errors.push(`tech_roles[${i}] 必须是对象`)
      return
    }
    for (const key of REQUIRED_ROLE_KEYS) {
      if (!(key in role)) errors.push(`tech_roles[${i}] 缺少必填键: ${key}`)
    }
    if (isNonEmptyString(role.id)) {
      if (roleIds.has(role.id)) errors.push(`tech_roles 角色 id 重复: ${role.id}`)
      roleIds.add(role.id)
    } else {
      errors.push(`tech_roles[${i}].id 必须是非空字符串`)
    }
    if (!Array.isArray(role.target_modules) || !role.target_modules.every(isNonEmptyString)) {
      errors.push(`tech_roles[${i}].target_modules 必须是非空字符串数组`)
    }
    for (const key of ['role_keywords', 'depends_on', 'depended_by']) {
      if (key in role && !(Array.isArray(role[key]) && role[key].every(isNonEmptyString))) {
        errors.push(`tech_roles[${i}].${key} 必须是非空字符串数组`)
      }
    }
  })

  // ── business_flows ───────────────────────────────────────────────────────
  const flows = arch.business_flows ?? []
  if (!Array.isArray(flows)) errors.push('business_flows 必须是数组')
  const flowList = Array.isArray(flows) ? flows : []
  const flowIds = new Set()
  flowList.forEach((flow, i) => {
    if (!isObject(flow)) {
      errors.push(`business_flows[${i}] 必须是对象`)
      return
    }
    for (const key of REQUIRED_FLOW_KEYS) {
      if (!(key in flow)) errors.push(`business_flows[${i}] 缺少必填键: ${key}`)
    }
    if (isNonEmptyString(flow.id)) {
      if (flowIds.has(flow.id)) errors.push(`business_flows 流程 id 重复: ${flow.id}`)
      flowIds.add(flow.id)
    } else {
      errors.push(`business_flows[${i}].id 必须是非空字符串`)
    }
    const steps = Array.isArray(flow.steps) ? flow.steps : []
    if (!Array.isArray(flow.steps)) errors.push(`business_flows[${i}].steps 必须是数组`)
    const stepIds = new Set()
    steps.forEach((step, j) => {
      if (!isObject(step)) {
        errors.push(`business_flows[${i}].steps[${j}] 必须是对象`)
        return
      }
      for (const key of REQUIRED_STEP_KEYS) {
        if (!(key in step)) errors.push(`business_flows[${i}].steps[${j}] 缺少必填键: ${key}`)
      }
      if (isNonEmptyString(step.id)) {
        if (stepIds.has(step.id)) errors.push(`business_flows[${i}].steps 步骤 id 重复: ${step.id}`)
        stepIds.add(step.id)
      } else {
        errors.push(`business_flows[${i}].steps[${j}].id 必须是非空字符串`)
      }
      if (step.tech_roles !== undefined) {
        if (!isStringList(step.tech_roles)) {
          errors.push(`business_flows[${i}].steps[${j}].tech_roles 必须是非空字符串数组`)
        } else {
          for (const rid of step.tech_roles) {
            if (!roleIds.has(rid)) errors.push(`business_flows[${i}].steps[${j}] 引用了未定义的角色: ${rid}`)
          }
        }
      }
      validateStepExtras(step, i, j, errors)
    })
    // branches[].to 必须在同一 flow 的步骤里（收集完全部 step id 之后再查）。
    steps.forEach((step, j) => {
      if (!isObject(step)) return
      const branches = Array.isArray(step.branches) ? step.branches : []
      branches.forEach((branch, k) => {
        if (!isObject(branch) || !isNonEmptyString(branch.to)) return
        if (!stepIds.has(branch.to)) {
          errors.push(`business_flows[${i}].steps[${step.id}].branches[${k}].to 引用了本 flow 中不存在的步骤 id: ${branch.to}`)
        }
        void j
      })
    })
  })

  // ── constraints ──────────────────────────────────────────────────────────
  const constraints = arch.constraints ?? []
  if (!Array.isArray(constraints)) errors.push('constraints 必须是数组')
  for (const [i, constraint] of (Array.isArray(constraints) ? constraints : []).entries()) {
    if (!isObject(constraint)) {
      errors.push(`constraints[${i}] 必须是对象`)
      continue
    }
    for (const key of REQUIRED_CONSTRAINT_KEYS) {
      if (!(key in constraint)) errors.push(`constraints[${i}] 缺少必填键: ${key}`)
    }
    if (!SUPPORTED_RULES.includes(constraint.rule)) {
      errors.push(`constraints[${i}].rule 不支持: ${JSON.stringify(constraint.rule)}，当前仅支持 ${SUPPORTED_RULES.join('、')}`)
    }
    for (const side of ['from', 'to']) {
      if (isNonEmptyString(constraint[side])) {
        if (!roleIds.has(constraint[side])) errors.push(`constraints[${i}].${side} 引用了未定义的角色: ${constraint[side]}`)
      } else {
        errors.push(`constraints[${i}].${side} 必须是非空字符串`)
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

/** step 的可选扩展：kind / sub_module_refs / branches（字段名同内核 schema）。 */
function validateStepExtras(step, i, j, errors) {
  const prefix = `business_flows[${i}].steps[${j}]`
  if (step.kind !== undefined && !STEP_KINDS.includes(step.kind)) {
    errors.push(`${prefix}.kind 必须为 'phase'|'step'|空（当前 ${JSON.stringify(step.kind)}）`)
  }
  if (step.sub_module_refs !== undefined) {
    if (!Array.isArray(step.sub_module_refs)) {
      errors.push(`${prefix}.sub_module_refs 必须是数组`)
    } else {
      step.sub_module_refs.forEach((ref, k) => {
        if (!isObject(ref)) {
          errors.push(`${prefix}.sub_module_refs[${k}] 必须是对象`)
          return
        }
        if ('group' in ref) {
          const items = ref.items
          const ok = Array.isArray(items) && items.every(item => isObject(item) && isNonEmptyString(item.module))
          if (!ok) errors.push(`${prefix}.sub_module_refs[${k}].group 必须有非空对象数组 items（每项含非空 module）`)
          return
        }
        if (!isNonEmptyString(ref.module)) errors.push(`${prefix}.sub_module_refs[${k}].module 必须是非空字符串`)
        if ('role' in ref && !isNonEmptyString(ref.role)) errors.push(`${prefix}.sub_module_refs[${k}].role 必须是非空字符串`)
        if ('kind' in ref && !['adapter', 'module'].includes(ref.kind)) {
          errors.push(`${prefix}.sub_module_refs[${k}].kind 必须为 'adapter'|'module'`)
        }
      })
    }
  }
  if (step.branches !== undefined) {
    if (!Array.isArray(step.branches)) {
      errors.push(`${prefix}.branches 必须是数组`)
    } else {
      step.branches.forEach((branch, k) => {
        if (!isObject(branch)) {
          errors.push(`${prefix}.branches[${k}] 必须是对象`)
          return
        }
        if (!isNonEmptyString(branch.to)) errors.push(`${prefix}.branches[${k}].to 必须是非空字符串`)
        if ('type' in branch && !BRANCH_TYPES.includes(branch.type)) {
          errors.push(`${prefix}.branches[${k}].type 必须为 'loop'|'if'|'fallback'`)
        }
        if ('condition' in branch && typeof branch.condition !== 'string') {
          errors.push(`${prefix}.branches[${k}].condition 必须是字符串`)
        }
      })
    }
  }
}

/**
 * 读目标架构。
 *
 * 只读、确定性：不做 UI、不改文件。文件不存在返回 `mode:'heuristic'` 并给
 * `reason`（"这个项目还没有业务定义"），绝不把「没写」说成「写了但为空」。
 *
 * @param {object} options
 * @param {string} options.projectRoot 项目根
 * @param {(path: string) => boolean} [options.exists] 便于测试注入
 * @param {(path: string) => string} [options.readFile] 便于测试注入
 * @returns {{ mode: 'declared'|'heuristic'|'invalid', path: string, arch: any, errors: string[], reason?: string }}
 */
export function readTargetArch({ projectRoot, exists = existsSync, readFile = path => readFileSync(path, 'utf8') }) {
  if (!isNonEmptyString(projectRoot)) {
    return { mode: 'heuristic', path: '', arch: null, errors: ['项目根缺失，读不到目标架构'], reason: '项目根缺失' }
  }
  const path = join(resolve(projectRoot), ...TARGET_ARCH_SEGMENTS)
  if (!exists(path)) {
    return {
      mode: 'heuristic',
      path,
      arch: null,
      errors: [],
      reason: '这个项目还没有业务定义（.coderef/target_arch.json 不存在）',
    }
  }
  let arch
  try {
    arch = JSON.parse(readFile(path))
  } catch (error) {
    return {
      mode: 'invalid',
      path,
      arch: null,
      errors: [`target_arch.json 读不了或不是合法 JSON：${String(error?.message ?? error)}`],
    }
  }
  const verdict = validateTargetArch(arch)
  if (!verdict.ok) return { mode: 'invalid', path, arch, errors: verdict.errors }
  return { mode: 'declared', path, arch, errors: [] }
}

/**
 * 人写的交接语义（可选扩展）：`target_arch.handoffs[{from,to,label}]`。
 *
 * 内核 schema 不校验这个顶层键（它只查必填键），所以写在这里不会让
 * `coderef_target_arch_set` 拒绝；但它仍然是**人写的口径**，不是我们从代码猜的。
 * 没有这个键时，交接文字只能退回「未标注交接」——不许自动命名成业务术语。
 *
 * @param {any} arch
 * @returns {Map<string, string>} `${from}|${to}` → label
 */
export function declaredHandoffs(arch) {
  const map = new Map()
  if (!isObject(arch) || !Array.isArray(arch.handoffs)) return map
  for (const item of arch.handoffs) {
    if (!isObject(item)) continue
    if (!isNonEmptyString(item.from) || !isNonEmptyString(item.to) || !isNonEmptyString(item.label)) continue
    map.set(`${item.from}|${item.to}`, item.label)
  }
  return map
}

/**
 * 目标架构里的业务流摘要（给工具摘要与页面页脚用）。
 * @param {any} arch
 */
export function describeTargetArch(arch) {
  if (!isObject(arch)) return { roles: 0, flows: 0, steps: 0, constraints: 0 }
  const flows = Array.isArray(arch.business_flows) ? arch.business_flows : []
  return {
    roles: Array.isArray(arch.tech_roles) ? arch.tech_roles.length : 0,
    flows: flows.length,
    steps: flows.reduce((n, flow) => n + (Array.isArray(flow?.steps) ? flow.steps.length : 0), 0),
    constraints: Array.isArray(arch.constraints) ? arch.constraints.length : 0,
  }
}
