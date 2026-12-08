/**
 * scan_list: the list of single-dimension audit views.
 *
 * It is a small, read-only tool — but it was also the one that used to accept a
 * nonexistent path and create `.coderef/audit_log` inside it. The kernel side is
 * fixed (patch 0003); this declaration still refuses an empty dimension list,
 * because "no dimensions" would be read as "nothing to audit".
 */

/** The eleven dimensions coderef_scan accepts. */
export const SCAN_DIMENSIONS = Object.freeze([
  'gov', 'agent', 'sca', 'td', 'integ', 'blind', 'inn', 'junk', 'resgap', 'simp', 'matu',
])

/** @param {{backend: any, projectRoot: string | (() => string), timeoutMs?: number}} ctx */
export function scanListToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: 'coderef_scan_list',
    description: [
      '列出单维度审计（coderef_scan）可用的全部维度及其说明。',
      '需要知道「能查哪些维度」时调用它，不要凭印象列举。',
      '这是只读的目录清单，不做任何审计、不改任何文件。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    kernelTool: 'coderef_scan_list',
    timeoutMs,
    // The backend was destructured but never handed to createKernelTool, so
    // every real call failed with "内核不可用". Zero test coverage hid it.
    ctx: { backend, projectRoot: root },
    buildArgs: args => ({ project_path: root() }),
    assert: result => {
      if (result === null || typeof result !== 'object') {
        return { ok: false, reason: 'scan_list 返回不是结构化对象' }
      }
      if (result.status === 'error' || typeof result.error === 'string') {
        return { ok: false, reason: String(result.error ?? '内核报告错误') }
      }
      const dimensions = result.dimensions ?? result.results ?? result.items
      if (!Array.isArray(dimensions) || dimensions.length === 0) {
        return { ok: false, reason: 'scan_list 未返回任何维度，不可当作「没有可审计维度」' }
      }
      return { ok: true, summary: `列出 ${dimensions.length} 个审计维度` }
    },
    render: result => {
      // render 是可被单独调用的：缺维度数组的输入不该让渲染层抛异常。
      const dimensions = result?.dimensions ?? result?.results ?? result?.items
      if (!Array.isArray(dimensions) || dimensions.length === 0) {
        return [{ type: 'text', text: '这次没有可展示的审计维度。' }]
      }
      return [{
        type: 'text',
        text: `可用审计维度（${dimensions.length} 个）：\n${JSON.stringify(dimensions, null, 2)}`,
      }]
    },
  }
}
