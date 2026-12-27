/** 左侧配置页 Host 路由：GET / POST、白名单校验与 runtime 原地更新。 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createConfigRouteHandler, CONFIG_ROUTE_PATH } from '../src/config-route.js'

const files = new Map()
const fs = {
  readFileSync: (p) => {
    if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return files.get(p)
  },
  writeFileSync: (p, text) => { files.set(p, text) },
  renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  mkdirSync: () => {},
}
const root = 'C:/fake-project'
const runtime = { confirm: 'auto', auditAuto: 'auto' }
const handle = createConfigRouteHandler({ projectRoot: root, runtime, fs })

function call(method, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = CONFIG_ROUTE_PATH
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k] = v },
    end(text) { this.text = text },
  }
  const p = handle(req, res)
  if (method === 'POST') {
    req.emit('data', Buffer.from(body))
    req.emit('end')
  }
  return p.then(() => ({ status: res.statusCode, body: JSON.parse(res.text) }))
}

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

await check('GET 默认返回三个可编辑项', async () => {
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.deepEqual(r.body.config, { confirm: 'auto', auditAuto: 'auto', hiddenStates: [] })
  assert.deepEqual(r.body.editable, ['confirm', 'auditAuto', 'hiddenStates'])
})

await check('POST 保存并原地更新 runtime（立即生效）', async () => {
  const r = await call('POST', JSON.stringify({ confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit'] }))
  assert.equal(r.status, 200)
  assert.equal(r.body.saved, true)
  assert.deepEqual(r.body.config, { confirm: 'review', auditAuto: 'manual', hiddenStates: ['audit'] })
  assert.equal(runtime.confirm, 'review')
  assert.equal(runtime.auditAuto, 'manual')
})

await check('GET 读回保存后的配置', async () => {
  const r = await call('GET')
  assert.equal(r.body.source, 'settings')
  assert.deepEqual(r.body.config.hiddenStates, ['audit'])
})

await check('POST 非法键 / 非法值拒绝且 runtime 不变', async () => {
  const r1 = await call('POST', JSON.stringify({ confirm: 'strict', evil: 1 }))
  assert.equal(r1.status, 400)
  assert.equal(runtime.confirm, 'review')
  const r2 = await call('POST', JSON.stringify({ confirm: 'nope' }))
  assert.equal(r2.status, 400)
  assert.equal(runtime.confirm, 'review')
})

await check('POST 坏 JSON 返回 400', async () => {
  const r = await call('POST', '{bad')
  assert.equal(r.status, 400)
})

await check('不支持的方法返回 405', async () => {
  const r = await call('DELETE')
  assert.equal(r.status, 405)
})

console.log(`\n${passed} checks passed`)
