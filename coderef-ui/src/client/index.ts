/**
 * clientBundle 预设的浏览器入口（约定为 src/client/index.ts）。
 * 本包实现是纯 JS，这里只做 apply/inject 的二次导出，保持 wire 名注册逻辑
 * 仍唯一存在于 ./index.js（verify-m0 第 4 项检查 src/client/ 下的 wire 名）。
 */
export { apply, inject } from './index.js'
