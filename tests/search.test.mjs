import assert from 'node:assert/strict'
import test from 'node:test'
import { handleSearch } from '../search.mjs'

async function search(q, params = {}, ip = 'test') {
  const url = new URL('http://localhost/api/search')
  url.search = new URLSearchParams({ q, ...params })
  let status, body
  await handleSearch(
    {},
    {
      writeHead(code) {
        status = code
      },
      end(value) {
        body = JSON.parse(value)
      },
    },
    url,
    ip,
  )
  return { status, ...body }
}

test('常用地名、别名和单字候选无需外部请求', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected fetch')
  })
  for (const [query, expected] of [
    ['东京', '东京'],
    ['京都', '京都'],
    ['杭州 西湖', '西湖'],
    ['北京故宫', '故宫博物院'],
    ['埃菲尔铁塔', '埃菲尔铁塔'],
    ['Tokyo Tower', '东京塔'],
    ['东', '东京'],
  ]) {
    const { status, results } = await search(query)
    assert.equal(status, 200)
    assert.equal(results[0].name, expected)
    assert.ok(results.every((p) => p.address && Number.isFinite(p.lat) && Number.isFinite(p.lng)))
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('验证关键词和坐标', async () => {
  for (const [q, params] of [
    [' '],
    ['x'.repeat(101)],
    ['上海', { lat: '1' }],
    ['上海', { lat: '1', lng: '' }],
    ['上海', { lat: '91', lng: '1' }],
    ['上海', { lat: 'a', lng: '1' }],
  ]) {
    const response = await search(q, params)
    assert.equal(response.status, 400)
    assert.ok(response.error)
  }
})

test('正确转换 Photon 结果并合并重复查询', async (t) => {
  const point = {
    properties: { name: '银座测试餐厅', countrycode: 'JP', city: '东京', state: '东京' },
    geometry: { type: 'Point', coordinates: [139.765, 35.672] },
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      features: [point, point, {}, { ...point, geometry: { type: 'Point', coordinates: [0, 200] } }],
    }),
  )
  const params = { lat: '35.673', lng: '139.766' }
  const [first, second] = await Promise.all([search('银座测试餐厅', params), search('银座测试餐厅', params)])
  assert.deepEqual(first, second)
  assert.deepEqual(first, await search('银座测试餐厅', params))
  assert.equal(fetch.mock.callCount(), 1)
  const [url] = fetch.mock.calls[0].arguments
  assert.equal(url.searchParams.get('lon'), '139.77')
  assert.equal(url.searchParams.get('lat'), '35.67')
  assert.equal(url.searchParams.get('q'), '银座测试餐厅')
  assert.equal(url.searchParams.get('lang'), 'default')
  assert.deepEqual(first, {
    status: 200,
    results: [{ name: '银座测试餐厅', address: '日本 · 东京', lat: 35.672, lng: 139.765 }],
  })
})

test('服务失败不缓存，优先显示可用候选', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }))
  assert.equal((await search('埃菲')).results[0].name, '埃菲尔铁塔')
  assert.equal((await search('未知地点')).status, 503)
  assert.equal((await search('未知地点')).status, 503)
  assert.equal(fetch.mock.callCount(), 3)
})

test('限制单一客户端的未缓存请求，不影响其他客户端和本地搜索', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ features: [] }))
  for (let i = 0; i < 24; i++) assert.equal((await search('test' + i, {}, 'A')).status, 200)
  assert.equal((await search('test24', {}, 'A')).status, 429)
  assert.equal((await search('test0', {}, 'A')).status, 200)
  assert.equal((await search('东京', {}, 'A')).status, 200)
  assert.equal((await search('test24', {}, 'B')).status, 200)
  assert.equal(fetch.mock.callCount(), 25)
})
