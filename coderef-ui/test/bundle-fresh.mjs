/**
 * UI 产物新鲜度：提交的 lib/client.js 必须与当前源码打出来的一字不差。
 *
 * 为什么要有这条：client.js 是提交进仓库的发布产物（宿主直接加载它），
 * 改了 src 却忘了 `npm run bundle` 时，测试、源码、真 GUI 会各自看到不同的插件。
 *
 * 做法：用 build/bundle-lib.mjs 在内存里打一份，和磁盘上的 lib/client.js 比。
 * 不写盘、不跑 git，所以不污染工作树；失败时只提示重跑 `npm run bundle`。
 *
 * 运行：node test/bundle-fresh.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { buildClientBundle, OUT_FILE } from '../build/bundle-lib.mjs'

test('lib/client.js 与当前源码打出来的一致（没有产物漂移）', async () => {
  const { wrapped } = await buildClientBundle()
  let committed
  try {
    committed = readFileSync(OUT_FILE, 'utf8')
  } catch {
    assert.fail('缺少 lib/client.js：先跑 `npm run bundle` 再提交')
  }
  const lf = text => text.replace(/\r\n/g, '\n')
  assert.equal(
    lf(committed),
    lf(wrapped),
    'lib/client.js 与源码不一致：跑 `npm run bundle` 重建后一起提交（不要手改产物）',
  )
})
