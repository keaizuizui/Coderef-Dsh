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
 */
import { createHash } from 'node:crypto'

import { ONTOLOGY_VERSION, listRules, observedRules } from '../rules/ontology.js'
import { PROV_CONTEXT, toProvArtifact } from './prov.js'

/** 产物包 schema 标识。 */
export const BUNDLE_SCHEMA = 'coderef.context-bundle/1'

/** 规范 JSON（对象键排序、无空白）——digest 的稳定输入。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/**
 * 计算上下文包摘要（不含 digest 字段本身）。
 * @param {any} bundle
 * @returns {string}
 */
export function bundleDigest(bundle) {
  if (bundle === null || typeof bundle !== 'object') return ''
  const { digest: _digest, ...rest } = bundle
  return `sha256:${createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex')}`
}

/**
 * 校验上下文包是否被改动过：重新算 digest 与记录一致才算过。
 * @param {any} bundle
 * @returns {boolean}
 */
export function verifyBundleDigest(bundle) {
  if (bundle === null || typeof bundle !== 'object') return false
  if (typeof bundle.digest !== 'string' || bundle.digest.length === 0) return false
  return bundle.digest === bundleDigest(bundle)
}

/**
 * 组装上下文包（纯函数）。
 *
 * @param {{ project?: string|null, artifacts?: any[], counts?: any, generatedBy?: string }} input
 * @returns {any}
 */
export function buildContextBundle({ project = null, artifacts = [], counts = null, generatedBy = 'coderef-dsh' } = {}) {
  const list = Array.isArray(artifacts) ? artifacts : []
  const rules = listRules()
  const bundle = {
    '@context': PROV_CONTEXT,
    schema: BUNDLE_SCHEMA,
    generatedBy: String(generatedBy),
    project: typeof project === 'string' && project.length > 0 ? project : null,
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
