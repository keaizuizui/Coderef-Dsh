/** 文件地址归一化：模型写出的 `/D:/...` 不能被拼成打不开的 session 资源地址。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeFileAddressPath } from '../src/client/index.js'

test('去掉盘符路径前多写的斜杠（</D:/...> → D:/...）', () => {
  assert.equal(
    normalizeFileAddressPath('/D:/deep/dsh-traeskill/.coderef/CODEREF_CHECKUP_2026-12-29.md'),
    'D:/deep/dsh-traeskill/.coderef/CODEREF_CHECKUP_2026-12-29.md',
  )
})

test('保留正常盘符路径与相对路径', () => {
  assert.equal(normalizeFileAddressPath('D:/deep/x.md'), 'D:/deep/x.md')
  assert.equal(normalizeFileAddressPath('.coderef/report/html/index.html'), '.coderef/report/html/index.html')
  assert.equal(normalizeFileAddressPath('./docs/wiki/README.md'), 'docs/wiki/README.md')
})

test('Windows 反斜杠与首尾空格归一，普通 POSIX 绝对路径不受影响', () => {
  assert.equal(normalizeFileAddressPath('  D:\\deep\\x.md  '), 'D:/deep/x.md')
  assert.equal(normalizeFileAddressPath('/tmp/a.md'), '/tmp/a.md')
})
