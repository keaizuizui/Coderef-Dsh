'use strict'
// turnKey 是会话轮次标识，不是密钥（已核实误报）
function buildTurnKey(session) {
  const turnKey = `${session}-turn`
  return turnKey
}

module.exports = { buildTurnKey }
