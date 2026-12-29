/**
 * 画布清单的项目根解析：**先看当前会话，再退回插件配置**。
 *
 * 实现已统一到 `../workspace-root.js`（与 pre-step 四态、报告页、宿主画布工具同一
 * 口径）；这里保留原导出路径，供画布路由、配置路由与既有测试继续引用。
 */
export { createSessionRootResolver } from '../workspace-root.js'
