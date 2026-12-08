import { clientBundle } from '../../packages/client/tsdown.client.ts'

// 本包是纯 JS 的本地 mod，没有 tsc 的 lib/types 产物：node 半直接用 src/index.js。
// clientBundle 预设的浏览器入口固定为 src/client/index.ts，故用一个薄封装
// 把真正的实现（./index.js）按 apply/inject 二次导出，复用上游的打包外壳。
export default clientBundle(import.meta.dirname, ['src/index.js'])
