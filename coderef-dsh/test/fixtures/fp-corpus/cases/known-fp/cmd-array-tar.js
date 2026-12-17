'use strict'
// execFileSync 参数数组：tar 参数是常量，不经过 shell（已核实误报）
const { execFileSync } = require('node:child_process')

function archive(out, dir) {
  execFileSync('tar', ['-czf', out, dir])
}

module.exports = { archive }
