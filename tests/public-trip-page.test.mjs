import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { allowedRequest, itinerary, selectPackage, validQuery } from '../fliggy-reader/reader.mjs'
import { createReaderServer } from '../fliggy-reader/server.mjs'
import { readPublicTripPage } from '../public-trip-page.mjs'

const id = '123000000001'
const query = { id, packageName: '海岸线B' }
const url = 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=' + id
const labels = ['套餐1\n海岸线A（单程）', '套餐2\n海岸线B（环线）', '套餐10\n夜景']
const sample = {
  id,
  verified: true,
  packageName: '套餐2 海岸线B（环线）',
  title: '海边一日游',
  text: '第1天 海滨-灯塔',
}
async function serve(t, service) {
  const previous = process.env.FLIGGY_READER_URL
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(async () => {
    if (previous === undefined) delete process.env.FLIGGY_READER_URL
    else process.env.FLIGGY_READER_URL = previous
    service.closeAllConnections()
    await new Promise((resolve) => service.close(resolve))
  })
  return (process.env.FLIGGY_READER_URL = 'http://127.0.0.1:' + service.address().port)
}

test('只允许商品编号与套餐名，商品、脚本及公开数据分域且仅支持 GET', () => {
  assert.ok(validQuery(query))
  for (const input of [
    null,
    { id: url, packageName: '' },
    { ...query, id: '12?abc' },
    { ...query, cookie: 'dummy' },
    { ...query, packageName: 'x\n' },
    { ...query, packageName: 'a'.repeat(121) },
  ]) {
    assert.equal(validQuery(input), false)
  }
  function allowed(resource, address, verb = 'GET') {
    return allowedRequest({ resourceType: () => resource, url: () => address, method: () => verb }, id)
  }
  assert.equal(allowed('document', url), true)
  assert.equal(allowed('script', 'https://g.alicdn.com/test'), true)
  assert.equal(allowed('xhr', 'https://acs-m.fliggy.hk/test'), true)
  assert.equal(allowed('xhr', 'https://acs-m.fliggy.hk/test', 'POST'), false)
  for (const [type, addr] of [
    ['script', 'https://g.alicdn.com.example.org/'],
    ['xhr', 'http://acs-m.fliggy.hk/test'],
    ['document', url + '&x=1'],
    ['document', url + '9'],
    ['image', url],
    ['script', 'https://127.0.0.1/'],
    ['script', 'https://g.alicdn.com:8080/test'],
    ['document', 'https://g.alicdn.com/'],
    ['xhr', 'https://example.invalid/'],
  ]) {
    assert.equal(allowed(type, addr), false)
  }
})

test('套餐编号和唯一名称严格定位，模糊匹配不能自动选默认套餐', () => {
  for (const key of ['套餐2', '2', '套餐 2', '海岸线 B', '海岸线ｂ', '套餐2：海岸线B（环线）']) {
    assert.equal(selectPackage(labels, key).selected.index, 1)
  }
  for (const key of ['', '海岸线', '套餐', '套餐9']) assert.equal(selectPackage(labels, key).selected, null)
  assert.equal(selectPackage(labels, '套餐1').selected.index, 0)
  assert.throws(() => selectPackage(['套餐2 A', '套餐2 B'], 'A'))
  assert.throws(() => selectPackage([], ''))
})

test('逐日标题优先于摘要，剔除无关段落，不接受错误套餐、漏天或空行程', () => {
  const { selected } = selectPackage(labels, '海岸线B')
  const summary = '套餐2·行程包含\n游玩\n3个景点，共玩约4小时\n灯塔·海滨·公园\n上门接 自行返回\n用户评价内容'
  const one = {
    header: '第1天海滨-灯塔-公园',
    stops: ['海滨', '灯塔', '公园'],
    details: ['集合地址：酒店上门接', '景点说明：长篇介绍'],
  }
  const two = { header: '第2天', stops: ['返程'], details: [] }
  const text = itinerary(summary, [one, two], selected)
  assert.match(text, /第1天 海滨-灯塔-公园/)
  assert.match(text, /第2天 返程/)
  assert.match(text, /上门接 自行返回/)
  assert.match(text, /集合地址：酒店上门接/)
  assert.doesNotMatch(text, /用户评价|景点说明|灯塔·海滨/)
  assert.throws(() => itinerary(summary.replace('套餐2', '套餐1'), [one], selected))
  assert.throws(() => itinerary(summary, [two], selected))
  assert.throws(() => itinerary(summary, [], selected))
  assert.throws(() => itinerary(summary, [{ ...one, stops: [], header: '第1天' }], selected))
})

test('主站只发送商品编号、套餐，不透传任意网址或密钥，返回可核验的固定来源', async (t) => {
  let count = 0
  const origin = await serve(
    t,
    createReaderServer(async (q) => {
      count++
      assert.deepEqual(q, query)
      return { ...sample, url: 'https://example.invalid/', extra: 'PRIVATE' }
    }),
  )
  const data = await readPublicTripPage({ ...query, url: 'https://example.invalid/', apiKey: 'PRIVATE' })
  const { id: ignored, ...expected } = sample
  assert.deepEqual(data, { ...expected, url })
  const invalid = await fetch(origin + '/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...query, url: 'https://example.invalid/' }),
  })
  assert.equal(invalid.status, 400)
  assert.equal(count, 1)
  assert.equal((await fetch(origin + '/health')).status, 200)
  await assert.rejects(readPublicTripPage({ ...query, id: 'https://example.invalid/' }), /商品编号/)
  delete process.env.FLIGGY_READER_URL
  await assert.rejects(readPublicTripPage(query), /未启用/)
})

test('同时只运行一个会话，失败时清除状态，用户取消可停止工作', async (t) => {
  const { resolve: started, promise: ready } = Promise.withResolvers()
  const { resolve: ended, promise: stopped } = Promise.withResolvers()
  let count = 0
  await serve(
    t,
    createReaderServer(async (_, signal) => {
      count++
      if (count === 1) {
        started()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        ended()
      }
      if (count <= 2) throw new Error('PRIVATE')
      return sample
    }),
  )
  const controller = new AbortController()
  const first = readPublicTripPage({ ...query, signal: controller.signal })
  await ready
  await assert.rejects(readPublicTripPage(query), /繁忙/)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  await stopped
  await assert.rejects(
    readPublicTripPage(query),
    (e) => !e.message.includes('PRIVATE') && e.message.includes('截图'),
  )
  assert.ok((await readPublicTripPage(query)).verified)
})

test('主站拒绝内部服务重定向、不匹配编号和超长响应', async (t) => {
  let count = 0
  await serve(
    t,
    createServer((req, res) => {
      assert.equal(req.url, '/read')
      count++
      if (count === 1) res.writeHead(302, { Location: '/redirected' }).end()
      else if (count === 2) res.end(JSON.stringify({ ...sample, id: '555' }))
      else res.end('a'.repeat(32769))
    }),
  )
  for (let i = 0; i < 3; i++) await assert.rejects(readPublicTripPage(query))
  assert.equal(count, 3)
})
