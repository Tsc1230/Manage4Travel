import test from 'node:test'
import assert from 'node:assert/strict'
import { travelTools, runTravelTool } from '../travel-tools.mjs'

const near = { lat: 35.012345, lng: 135.765432 }
const weather = { ...near, startDate: '2027-04-02', days: 2 }
const fixture = () =>
  Response.json({
    timezone: 'Asia/Tokyo',
    daily: {
      time: ['2027-04-01', '2027-04-02', '2027-04-03'],
      temperature_2m_max: [13, 22, null],
      temperature_2m_min: [2, 15, -1],
      precipitation_probability_max: [97, 0, 102],
      weather_code: [80, 1, null],
    },
  })

test('规划工具只公开指定函数，参数为严格对象', () => {
  assert.deepEqual(
    travelTools.map((t) => t.name),
    ['search_places', 'calculate_route', 'get_weather'],
  )
  for (const tool of travelTools) {
    assert.equal(tool.type, 'function')
    assert.equal(tool.strict, true)
    assert.deepEqual(tool.parameters.required, Object.keys(tool.parameters.properties))
    assert.equal(tool.parameters.additionalProperties, false)
  }
})

test('本地地名、错误参数、非地名信息与取消请求不调用外部服务', async () => {
  let calls = 0
  const options = {
    request: async () => {
      calls++
      return Response.json({})
    },
  }
  const kyoto = await runTravelTool('search_places', { query: '京都', lat: null, lng: null }, options)
  assert.equal(kyoto.data.results[0].name, '京都')
  assert.equal(kyoto.source, undefined)
  for (const [name, args] of [
    ['other', {}],
    ['search_places', null],
    ['search_places', { query: 'test', lat: 1 }],
    ['search_places', { query: 'example@example.com' }],
    ['search_places', { query: 'https://example.org' }],
    ['get_weather', { ...weather, lat: -91 }],
    ['get_weather', { ...weather, days: 8 }],
    ['get_weather', { ...weather, startDate: '2027-02-30' }],
  ])
    assert.ok((await runTravelTool(name, args, options)).data.error)
  await assert.rejects(runTravelTool('get_weather', weather, { ...options, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  })
  assert.equal(calls, 0)
})

test('地点工具复用地图的坐标取整、合并相同查询与来源', async () => {
  const calls = []
  const request = async (url, config) => {
    calls.push({ url, config })
    return Response.json({
      features: [
        {
          properties: { name: '地名示例', countrycode: 'JP' },
          geometry: { type: 'Point', coordinates: [135, 35] },
        },
      ],
    })
  }
  const query = { ...near, query: '地名示例', notes: 'PRIVATE', url: 'https://example.invalid/PRIVATE' }
  const first = await runTravelTool('search_places', query, { userId: 4, request })
  assert.equal(first.data.results[0].name, '地名示例')
  assert.match(first.source.url, /openstreetmap.org/)
  assert.deepEqual(await runTravelTool('search_places', query, { userId: 5, request }), first)
  assert.equal(calls.length, 1)
  const { url, config } = calls[0]
  assert.equal(url.searchParams.get('lat'), '35.01')
  assert.equal(url.searchParams.get('lon'), '135.77')
  assert.equal(config.redirect, 'error')
  assert.doesNotMatch(url.href, /PRIVATE|example.invalid/)
  assert.equal(config.headers.Authorization, undefined)
})

test('分段路程与耗时是本地估算，支持跨日期变更线，不接受无效模式或坐标', async () => {
  const a = { lat: 0, lng: 179.995, mode: 'walk' }
  const b = { lat: 0, lng: -179.995, mode: 'bike' }
  const calc = (points) => runTravelTool('calculate_route', { points })
  const { data } = await calc([a, b, a])
  assert.equal(data.totalStraightMeters, 2224)
  assert.equal(data.totalEstimatedMinutes, 25)
  assert.equal(data.legs[0].estimatedMinutes, 6)
  assert.equal(data.legs[1].estimatedMinutes, 19)
  assert.match(data.note, /估算/)
  for (const invalid of [
    null,
    [a],
    [a, { ...b, mode: '__proto__' }],
    [a, { ...b, lng: 180.5 }],
    Array(25).fill(a),
  ])
    assert.ok((await calc(invalid)).data.error)
})

test('天气请求只含粗略坐标，按当地日期截取预报、合并请求并标明署名和缺失', async () => {
  const calls = []
  const request = async (url, config) => {
    calls.push({ url, config })
    return fixture()
  }
  const get = (args) => runTravelTool('get_weather', { ...weather, ...args }, { request })
  const [first, today] = await Promise.all([
    get({ notes: 'PRIVATE', url: 'https://example.invalid/' }),
    get({ startDate: null, days: 1 }),
  ])
  assert.deepEqual(first.data.forecast, [
    { date: '2027-04-02', highC: 22, lowC: 15, maxPrecipitationProbabilityPercent: 0, wmoCode: 1 },
    { date: '2027-04-03', lowC: -1 },
  ])
  assert.equal(first.data.partial, false)
  assert.equal(first.data.timezone, 'Asia/Tokyo')
  assert.equal(today.source.url, 'https://open-meteo.com/')
  assert.equal(today.data.forecast[0].date, '2027-04-01')
  assert.equal((await get({ days: 3 })).data.partial, true)
  assert.match((await get({ startDate: '2027-04-04' })).data.error, /无该日期/)
  assert.equal(calls.length, 1)
  const { url, config } = calls[0]
  assert.equal(url.origin, 'https://api.open-meteo.com')
  assert.equal(url.searchParams.get('latitude'), '35.0')
  assert.equal(url.searchParams.get('longitude'), '135.8')
  assert.equal(url.searchParams.get('timezone'), 'auto')
  assert.doesNotMatch(url.href, /PRIVATE|2027|example.invalid/)
  assert.equal(config.redirect, 'error')
  assert.equal(config.headers.Authorization, undefined)
  assert.ok(config.signal instanceof AbortSignal)
})

test('预报服务失败和数据异常可重试，不泄露上游报错', async () => {
  const args = { ...weather, lat: 10 }
  for (const request of [
    async () => new Response('PRIVATE', { status: 503 }),
    async () => Response.json({ daily: { time: ['invalid'] } }),
    async () => {
      throw new Error('PRIVATE')
    },
  ]) {
    const { data, source } = await runTravelTool('get_weather', args, { request })
    assert.ok(data.error)
    assert.doesNotMatch(data.error, /PRIVATE/)
    assert.equal(source, undefined)
  }
  assert.equal((await runTravelTool('get_weather', args, { request: fixture })).data.forecast.length, 2)
})
