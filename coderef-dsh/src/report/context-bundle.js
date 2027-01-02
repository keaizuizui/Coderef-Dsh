/**
 * 可携带上下文包（context bundle，6.7.5 / 借鉴 trustgraph 的 Context Cores `.tgx` 思路）。
 *
 * 把「成果清单 + 血统 + PROV 映射 + 规则本体摘要」打成一个**确定性、可校验**的 JSON：
 *   - `schema`: `coderef.context-bundle/1`
 *   - `artifacts[]`: 8 类成果（id/title/status/source/coverage/updatedAt/provenance/prov）
 *   - `rulesOntology`: 规则本体版本、总数、observed（观察态 id 列表）、active 数
 *   - `digest`: 去掉 digest 后的规范 JSON 的 sha256（`sha256:<64hex>`）——可校验是否被改动
 *
 * 纪律：纯函数（输入 artifacts/规则本体，不读盘、不看时钟）；同样的输入必须得到**同一个 digest**；
 * 只读导出（CLI 默印 stdout，`--out` 才写文件）；不改现有 artifacts 路由/UI 结构。
 * 可携带：`project` 只保留不含路径的目录名（basename），本机用户名/绝对路径不进 bundle/digest。
 */
import { createHash } from 'node:crypto'

import { ONTOLOGY_VERSION, listRules, observedRules } from '../rules/ontology.js'
import { PROV_CONTEXT, toProvArtifact } from './prov.js'

/** 产物包 schema 标识。 */
export const BUNDLE_SCHEMA = 'coderef.context-bundle/1'

/**
 * 排序键的规范 JSON（输入必须已经过 JSON 归一化，见 canonicalJson）。
 * @param {any} value
 * @returns {string}
 */
function sortedJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${sortedJson(value[key])}`).join(',')}}`
}

/**
 * 规范 JSON（对象键排序、无空白）——digest 的稳定输入。
 *
 * 先按 `JSON.stringify` 的真实语义归一化（对象里值为 undefined/function/symbol 的键被丢掉、
 * 数组里的 undefined 写 null、顶层 undefined 写 null），再排序键递归——保证「算 digest 的」
 * 就是「写出去的」，缺字段的输入落盘后重算仍得到同一个 digest。
 * @param {any} value
 * @returns {string}
 */
function canonicalJson(value) {
  const text = JSON.stringify(value)
  const normalized = JSON.parse(text === undefined ? 'null' : text)
  return sortedJson(normalized)
}

/**
 * 计算上下文包摘要（不含 digest 字段本身）。
 * 对循环引用/无法序列化的输入返回空串（不抛）。
 * @param {any} bundle
 * @returns {string}
 */
export function bundleDigest(bundle) {
  if (bundle === null || typeof bundle !== 'object') return ''
  try {
    const { digest: _digest, ...rest } = bundle
    return `sha256:${createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex')}`
  } catch {
    return ''
  }
}

/**
 * 校验上下文包是否被改动过：重新算 digest 与记录一致才算过。
 * 畸形/循环引用输入返回 false（不抛）。
 * @param {any} bundle
 * @returns {boolean}
 */
export function verifyBundleDigest(bundle) {
  try {
    if (bundle === null || typeof bundle !== 'object') return false
    if (typeof bundle.digest !== 'string' || bundle.digest.length === 0) return false
    return bundle.digest === bundleDigest(bundle)
  } catch {
    return false
  }
}

/**
 * 把 project 归一成不含路径的目录名（可携带：不留本机用户名/绝对路径）。
 * 非字符串、空串、`.`/`..`、只剩盘符或全是分隔符 → null。
 * @param {unknown} project
 * @returns {string|null}
 */
function projectLabel(project) {
  if (typeof project !== 'string') return null
  const trimmed = project.trim().replace(/[\\/]+$/, '')
  if (trimmed.length === 0) return null
  const base = trimmed.split(/[\\/]/).pop() ?? ''
  if (base.length === 0 || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) return null
  return base
}

/**
 * 组装上下文包（纯函数）。
 *
 * @param {{ project?: string|null, artifacts?: any[], counts?: any, generatedBy?: string }|null} [input]
 * @returns {any}
 */
export function buildContextBundle(input = {}) {
  const { project = null, artifacts = [], counts = null, generatedBy = 'coderef-dsh' } = input ?? {}
  const list = Array.isArray(artifacts) ? artifacts.filter(item => item !== null && typeof item === 'object') : []
  const rules = listRules()
  const bundle = {
    '@context': PROV_CONTEXT,
    schema: BUNDLE_SCHEMA,
    generatedBy: typeof generatedBy === 'string' && generatedBy.length > 0 ? generatedBy : 'coderef-dsh',
    project: projectLabel(project),
    rulesOntology: {
      version: ONTOLOGY_VERSION,
      total: rules.length,
      active: rules.filter(r => r.status === 'active').length,
      observed: observedRules().map(r => r.id),
    },
    counts: counts ?? null,
    artifacts: list.map(item => ({
      id: item.id,
      title: item.title,
      status: item.status,
      source: item.source,
      coverage: item.coverage,
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : null,
      provenance: item.provenance ?? null,
      prov: toProvArtifact(item),
    })),
  }
  bundle.digest = bundleDigest(bundle)
  return bundle
}
