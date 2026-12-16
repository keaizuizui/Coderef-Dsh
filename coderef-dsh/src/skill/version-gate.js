/**
 * 版本门槛：内核与插件的主/次版本不一致时，「照当前设置干活，并提议一次对齐」。
 *
 * 出处（Koin Skills Limits 段）：技能面向 Koin 4.2.2+ / Kotlin 2.3.20+；老版本
 * *"work with what they have and propose the upgrade once"*。
 *
 * 三条纪律：
 *   1. **不拦**：版本不一致不等于不能干活，任何工具都不因此被拒绝；
 *   2. **提议一次**：真正的「只提一次」由 `skill/proposal-once.js` 执行，这里只判
 *      该不该提（`shouldPropose`）；
 *   3. **读不到就说读不到**：内核版本取自 `core/version.py`（版本唯一真源）。
 *      读不到时 `known:false`，不猜、不编一个「兼容」。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { compareVersions } from '../health/host.js'

/** 与内核版本真源对应的文件（相对内核根）。 */
export const KERNEL_VERSION_FILE = join('core', 'version.py')

/**
 * 从 `core/version.py` 读内核版本。
 * @param {string} kernelHome
 * @returns {{ version: string, known: boolean, reason?: string }}
 */
export function readKernelVersion(kernelHome) {
  if (typeof kernelHome !== 'string' || kernelHome.length === 0) {
    return { version: '', known: false, reason: '没有内核目录（未安装 or CODEREF_HOME 未设置）' }
  }
  try {
    const text = readFileSync(join(kernelHome, KERNEL_VERSION_FILE), 'utf8')
    const match = /^__version__\s*=\s*["']([^"']+)["']/mu.exec(text)
    if (match === null) return { version: '', known: false, reason: 'core/version.py 里没有 __version__' }
    return { version: match[1], known: true }
  } catch (error) {
    return { version: '', known: false, reason: `读不到内核版本：${String(error?.message ?? error)}` }
  }
}

/**
 * @param {string} version
 * @returns {number | null} 主版本号
 */
function majorOf(version) {
  const match = /^(\d+)\.\d+\.\d+/u.exec(String(version ?? '').trim())
  return match === null ? null : Number(match[1])
}

/**
 * 判版本关系。
 *
 * @param {{ plugin: string, kernel: string }} input
 * @returns {{
 *   known: boolean,
 *   compatible: boolean,
 *   relation: 'same'|'kernel-newer'|'kernel-older'|'unknown',
 *   shouldPropose: boolean,
 *   message: string,
 * }}
 */
export function versionGate({ plugin, kernel } = {}) {
  const order = compareVersions(String(kernel ?? ''), String(plugin ?? ''))
  const kernelMajor = majorOf(kernel)
  const pluginMajor = majorOf(plugin)
  if (order === null || kernelMajor === null || pluginMajor === null) {
    return {
      known: false,
      compatible: true,
      relation: 'unknown',
      shouldPropose: false,
      message: '',
    }
  }
  const relation = order === 0 ? 'same' : order > 0 ? 'kernel-newer' : 'kernel-older'
  // 只有主版本不同才值得提一次；次/补丁差异是常规演进，提了就是噪音。
  const compatible = kernelMajor === pluginMajor
  const message = compatible
    ? ''
    : [
      `[版本] 内嵌判定层 ${String(kernel)} 与本插件 ${String(plugin)} 主版本不一致（${relation}）：`,
      '按当前设置继续干活，不因此拒绝任何调用；建议一次性对齐版本（升级插件或内核，二选一），不要每轮重复确认。',
    ].join('')
  return { known: true, compatible, relation, shouldPropose: !compatible, message }
}
