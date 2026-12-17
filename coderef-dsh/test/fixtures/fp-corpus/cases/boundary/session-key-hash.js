'use strict'
// 变量名像 turnKey，实际是拿它算签名摘要：同一规则、片段不同，指纹必须失配
const crypto = require('node:crypto')

function sign(session, turnKey) {
  return crypto.createHash('sha256').update(`${session}:${turnKey}`).digest('hex')
}

module.exports = { sign }
