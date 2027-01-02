/**
 * PROV 风格映射（6.7.5 / 借鉴 trustgraph-ai/trustgraph 的 PROV-O 溯源 subgraph 模型）。
 *
 * 只做「映射视图」：把现有 artifacts 的 `provenance`（生成方 / 生成时间 / 产物文件与指纹 / stale）
 * 翻译成 PROV 的三元故事——**Entity（产物）由 Activity（一次生成）产出、Activity 由 Agent（生成方）负责、
 * Entity 派生自源文件 Entity（带指纹）**。不改现有 `provenance` 字段、不引 RDF 依赖（纯 JSON 对象）。
 *
 * 术语对照（TrustGraph 的 subgraph 模型：一次生成 = 一条 Activity，而不是每个字段都重述一遍）：
 *   - `prov:Entity` / `prov:wasGeneratedBy` / `prov:Activity` / `prov:atTime`
 *   - `prov:wasAssociatedWith` / `prov:Agent`
 *   - `prov:wasDerivedFrom`（源文件 + `coderef:fingerprint` / `coderef:bytes`）
 *   - `coderef:stale` / `coderef:note`（沿用现有诚实口径）
 */

/** 简化的 JSON-LD context（供外部消费方识别命名空间；内部不解析）。 */
export const PROV_CONTEXT = Object.freeze({
  prov: 'http://www.w3.org/ns/prov#',
  coderef: 'https://coderef.local/ns#',
})

/** 把展示名转成稳定 slug（id 用）。 */
function slugOf(text, fallback = 'unknown') {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw.length === 0) return fallback
  const slug = raw.replace(/（[^）]*）/g, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return slug.length > 0 ? slug : fallback
}

/**
 * 把一条 artifacts 结果映射成 PROV 风格的视图对象；没有 provenance 的条目只给基础 Entity。
 *
 * @param {any} item artifacts 列表里的一条（含 id/title/status/source/coverage/updatedAt/provenance）
 * @returns {any|null}
 */
export function toProvArtifact(item) {
  if (item === null || typeof item !== 'object') return null
  const id = String(item.id ?? '')
  if (id.length === 0) return null
  // provenance 必须是普通对象（数组不算血统）；files 只保留带非空 path 字符串的项——不编 undefined 源文件实体。
  const prov = item.provenance !== null && typeof item.provenance === 'object' && !Array.isArray(item.provenance)
    ? item.provenance
    : null
  const activityId = `coderef:activity/${id}/${prov && prov.generatedAt !== null && prov.generatedAt !== undefined ? String(prov.generatedAt) : 'unknown'}`
  const agentSlug = slugOf(prov ? prov.generator : '', 'unknown')
  const files = Array.isArray(prov?.files)
    ? prov.files.filter(f => f !== null && typeof f === 'object' && typeof f.path === 'string' && f.path.length > 0)
    : []
  return {
    '@id': `coderef:entity/artifact/${id}`,
    '@type': 'prov:Entity',
    label: String(item.title ?? id),
    'coderef:status': typeof item.status === 'string' ? item.status : null,
    'coderef:source': typeof item.source === 'string' ? item.source : null,
    'coderef:coverage': typeof item.coverage === 'string' ? item.coverage : null,
    ...(prov === null
      ? {}
      : {
          'prov:wasGeneratedBy': {
            '@id': activityId,
            '@type': 'prov:Activity',
            'prov:atTime': prov.generatedAt ?? null,
            'prov:wasAssociatedWith': {
              '@id': `coderef:agent/${agentSlug}`,
              '@type': 'prov:Agent',
              label: String(prov.generator ?? ''),
            },
          },
          'prov:wasDerivedFrom': files.map(f => ({
            '@id': `coderef:entity/file/${f.path}`,
            '@type': 'prov:Entity',
            label: String(f.path),
            'coderef:fingerprint': f.fingerprint ?? null,
            'coderef:bytes': f.bytes ?? null,
          })),
          'coderef:stale': prov.stale ?? 'unknown',
          ...(typeof prov.note === 'string' && prov.note.length > 0 ? { 'coderef:note': prov.note } : {}),
        }),
  }
}
