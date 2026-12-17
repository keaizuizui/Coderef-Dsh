'use strict'
// 参数数组式调用：不经过 shell，外部输入拼不进命令（已核实误报）
const { execFileSync, execSync } = require('node:child_process')

function removeGenerated(path) {
  execFileSync('rm', ['-rf', path])
}

// 同一文件里的另一处：shell 拼接，片段不同，指纹必须失配（边界语料）
function removeByShell(dir) {
  return execSync(`rm -rf ${dir}`)
}

module.exports = { removeGenerated, removeByShell }
