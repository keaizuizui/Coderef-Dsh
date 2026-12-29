/** 观察只收「人说的话」：工具结果与助理长文不得截成半截原文塞进侧栏。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observe } from '../src/client/observer.js'

const frame = (type, text) => ({
  type: 'event',
  event: {
    type,
    time: Date.now(),
    data: { role: type === 'user/message' ? 'user' : 'assistant', content: [{ type: 'text', text }] },
  },
})
const fakeRemote = (frames) => ({
  async follow() {
    return (async function* () {
      for (const f of frames) yield { accept() {}, value: f }
    })()
  },
})
const flush = () => new Promise(resolve => setTimeout(resolve, 30))

test('工具结果与助理长文不进观察（即使命中「超时/失败」关键词）', async () => {
  const observations = []
  const longTool = '{"defaultBranchRef":{"name":"main"} gh_exit=0 https_error=操作超时。' + 'x'.repeat(400)
  observe(
    fakeRemote([frame('tool/result', longTool), frame('assistant/message', 'Commit and push patch 失败，重试')]),
    's-role-1',
    entry => observations.push(entry),
    error => { throw error },
  )
  await flush()
  assert.equal(observations.length, 0, '工具/助理原文不应进入「梦注意到了什么」')
})

test('人说的话仍按信号词记录且正文完整', async () => {
  const observations = []
  const text = '记住：以后都不要直接覆盖安装，上次超时失败的根因是缓存锁'
  observe(fakeRemote([frame('user/message', text)]), 's-role-2',
    entry => observations.push(entry), error => { throw error })
  await flush()
  assert.equal(observations.length, 1)
  assert.equal(observations[0].role, 'you')
  assert.equal(observations[0].text, text)
})
