import { withReportOutput, toReport } from './host-tool-output.js'

/**
 * 资产链的入口：`coderef_asset_chain`（**宿主侧**工具，不进内核表）。
 *
 * 为什么需要它（盘点第 6 号半成品）：
 * 注入里有一行「这项目里哪些做法值得留下来，还没有记下一条。要我梳理吗？」，
 * 但**没有任何工具或按钮能登记**——那句话说得很对，路是断的。
 *
 * 资产链的本意是「把项目里值得留下的做法登记下来，以后照着做」。
 * 它的三步是 assess（够不够格）→ normalize（名字归一）→ replicate（缺口清单），
 * 全是**主动**动作，靠人（或 AI 代人）给候选，不是被写文件事件推进的。
 *
 * 三条刻意的设计：
 *   1. 先问够不够格，不硬塞：`assess` 自己会拒（采用数不够、证据不足），
 *      工具原样转达理由，不当成错误，也不帮忙凑数。
 *   2. 登记要带证据：没有证据的「好设计」等于印象，这部分 `assess` 已经卡了。
 *   3. 只登记、不改代码：`replicate` 只产缺口报告，没有任何 apply/write 出口。
 */

/** 只读的一步：列出已经登记了什么。 */
function listAssets(chain, session) {
  const state = chain.status(session)
  const names = Array.isArray(state?.acceptedAssets) ? state.acceptedAssets : []
  if (names.length === 0) {
    return {
      ok: true,
      count: 0,
      summary: '还没有登记过任何「值得留下的设计」。想登记就说一个做法（比如「统一的错误封装」）。',
    }
  }
  return {
    ok: true,
    count: names.length,
    assets: names,
    summary: [`已经登记 ${names.length} 项：`, ...names.map(n => `  ${n}`)].join('\n'),
  }
}

/**
 * @param {object} options
 * @param {any} options.assetChain createAssetChain 的返回
 * @param {() => string} [options.projectRoot]
 * @returns {any} 工具定义
 */
export function buildAssetChainTool({ assetChain, projectRoot } = {}) {
  /**
   * @param {{ name?: string, aliases?: string, workflows?: number, evidence?: string }} args
   * @returns {any}
   */
  function runner(args = {}) {
    if (assetChain === null || typeof assetChain !== 'object') {
      return { ok: false, reason: '资产链不可用，现在登记不了。' }
    }
    // 资产链按项目记，不按会话
    const session = 'global'

    const name = String(args.name ?? '').trim()
    if (name.length === 0) return listAssets(assetChain, session)

    const aliases = String(args.aliases ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
    const evidence = String(args.evidence ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)

    let verdict
    try {
      verdict = assetChain.assess({
        sessionId: session,
        canonical: name,
        aliases,
        // 采用数：没给就按 0，让 assess 自己说「还差几个」——
        // 替用户猜一个数，等于帮他凑够门槛
        workflows: Number.isFinite(args.workflows) ? Number(args.workflows) : 0,
        evidence: evidence.length > 0 ? evidence : [],
      })
    } catch (error) {
      return { ok: false, reason: `登记时出错：${String(error?.message ?? error)}` }
    }

    if (verdict?.accepted !== true) {
      // 判不过不是错误，是「还差什么」——原样转达
      return {
        ok: false,
        accepted: false,
        name,
        reason: String(verdict?.reason ?? '这条链没有收下这项登记，也没说原因'),
      }
    }

    return {
      ok: true,
      accepted: true,
      name: String(verdict?.canonical ?? name),
      summary: `已登记「${String(verdict?.canonical ?? name)}」。以后说这个名字，我就知道你说的是哪个做法。`,
    }
  }

  const def = {
    name: 'coderef_asset_chain',
    description: [
      '登记「这个项目里值得留下来的做法」，或查看已经登记了什么。',
      '侧栏说「哪些做法值得留下来，还没有记下一条」，就是等你调它登记。',
      '不传 name 时只列出已登记的；传了 name 才真的登记。',
      '够不够格由这条链自己判（采用数够不够、有没有证据），判不过会告诉你还差什么，不凑数。',
      '只登记、不改代码。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '这个做法叫什么（唯一的名字，比如「统一的错误封装」）。不给则只查看。',
        },
        aliases: {
          type: 'string',
          description: '别名，逗号分隔（同一个做法在别处的叫法）。可选。',
        },
        workflows: {
          type: 'number',
          description: '有多少条流程用到它。这是「够不够格」的判据之一。',
        },
        evidence: {
          type: 'string',
          description: '证据在哪（文件路径或说明），逗号分隔。没有证据登记不下来。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    execute(args = {}) {
      return Promise.resolve(runner(args)).then(toReport)
    },
  }
  return withReportOutput(def)
}
