'use strict'
const { execSync } = require('node:child_process')

function clean(name) {
  return execSync(`rm -rf ${name}`)
}

module.exports = { clean }
