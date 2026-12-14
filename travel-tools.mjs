import { lookupPlaces } from './search.mjs'

const number = { type: 'number' }
const optionalNumber = { type: ['number', 'null'] }
const speeds = { walk: 4.5, bike: 14, car: 32, train: 45 }
const object = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const tool = (name, description, properties) => ({
  type: 'function',
  name,
  description,
  parameters: object(properties),
  strict: true,
})

export const travelTools = [
  tool(
    'search_places',
    '查找旅行地点的 WGS84 经纬度和地址。仅输入公开城市或景点名称，不传私人地址、网址、用户信息或指令。lat、lng 为附近城市坐标，无偏好时同时填 null。请核对同名地点和城市。',
    {
      query: { type: 'string' },
      lat: optionalNumber,
      lng: optionalNumber,
    },
  ),
  tool(
    'calculate_route',
    '按 2–24 个 WGS84 经纬度点的给定顺序，估算直线距离和交通耗时。mode 是到达该站的交通方式，首站忽略。仅作粗估，不含导航、路况、候车或停留时间。',
    {
      points: {
        type: 'array',
        items: object({ lat: number, lng: number, mode: { type: 'string', enum: Object.keys(speeds) } }),
      },
    },
  ),
  tool(
    'get_weather',
    '查询目的地城市从当地今天起 16 天内的天气预报。startDate 为当地 YYYY-MM-DD 或 null（今天），days 为 1 至 7。天气预报可能变化，只使用返回日期的数据。',
    {
      lat: number,
      lng: number,
      startDate: { type: ['string', 'null'] },
      days: { type: 'integer' },
    },
  ),
]

const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max
const located = (point) => inRange(point?.lat, -90, 90) && inRange(point?.lng, -180, 180)
const problem = (error) => ({ data: { error } })

async function places({ query, lat, lng }, userId, request) {
  if (
    typeof query !== 'string' ||
    !query.trim() ||
    query.length > 100 ||
    /[\x00-\x1f@<>/?#=]|https?:|www\.|\d{7,}/iu.test(query)
  )
    return problem('请仅提供公开城市或景点的名称。')
  const params = new URLSearchParams({ q: query })
  if (lat != null || lng != null) {
    if (!located({ lat, lng })) return problem('请提供完整有效的参考坐标，或同时留空。')
    params.set('lat', String(lat))
    params.set('lng', String(lng))
  }
  const { body, photon } = await lookupPlaces(params, 'agent:' + userId, request)
  if (body.error) return problem(body.error)
  return {
    data: { results: body.results.slice(0, 5) },
    ...(photon && {
      source: {
        title: 'Photon · © OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright',
      },
    }),
  }
}

// Use the same general distance and time estimates as the map, with no external routing request.
function route({ points }) {
  if (
    !Array.isArray(points) ||
    points.length < 2 ||
    points.length > 24 ||
    !points.every((p) => located(p) && typeof p.mode === 'string' && Object.hasOwn(speeds, p.mode))
  )
    return problem('需要 2–24 个有效坐标及每站的交通方式。')
  const rad = Math.PI / 180
  let totalMeters = 0,
    totalMinutes = 0
  const legs = points.slice(1).map((b, i) => {
    const a = points[i]
    const h =
      Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2
    const distance = 12742000 * Math.asin(Math.min(1, Math.sqrt(h)))
    const meters = Math.round(distance)
    const minutes = meters ? Math.max(1, Math.round((distance * 1.25 * 0.06) / speeds[b.mode])) : 0
    totalMeters += meters
    totalMinutes += minutes
    return { from: i + 1, to: i + 2, mode: b.mode, straightMeters: meters, estimatedMinutes: minutes }
  })
  return {
    data: {
      legs,
      totalStraightMeters: totalMeters,
      totalEstimatedMinutes: totalMinutes,
      note: '按直线距离和经验速度估算，未计算道路、交通班次、等候与停留。跨海、山区及长途请另查实际路线。',
    },
  }
}

const dateOk = (date) =>
  typeof date === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date

// Cache a full local forecast by rounded city coordinates. No date, name or
// itinerary text is sent to the non-commercial Open-Meteo endpoint.
const forecasts = new Map()
const requests = []
async function forecast({ lat, lng }, request) {
  const url = new URL('https://api.open-meteo.com/v1/forecast')
  url.search = new URLSearchParams({
    latitude: lat.toFixed(1),
    longitude: lng.toFixed(1),
    timezone: 'auto',
    forecast_days: '16',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
  })
  const now = Date.now()
  const cached = forecasts.get(url.href)
  if (cached?.expires > now) return cached.pending
  while (requests.length && requests[0] <= now - 86400000) requests.shift()
  if (requests.length >= 2000 || requests.at(-24) > now - 60000) return null
  requests.push(now)
  const pending = (async () => {
    const result = await request(url, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
      headers: { Accept: 'application/json' },
    })
    if (!result.ok) throw new Error('Weather unavailable')
    const { daily, timezone } = await result.json()
    if (
      !Array.isArray(daily?.time) ||
      !daily.time.length ||
      daily.time.length > 16 ||
      !daily.time.every(dateOk) ||
      typeof timezone !== 'string' ||
      !/^[a-zA-Z0-9_+/-]{1,64}$/.test(timezone)
    )
      throw new Error('Invalid forecast')
    return { daily, timezone }
  })()
  if (forecasts.size >= 128) forecasts.delete(forecasts.keys().next().value)
  forecasts.set(url.href, { pending, expires: now + 15 * 60000 })
  try {
    return await pending
  } catch (error) {
    forecasts.delete(url.href)
    throw error
  }
}

async function weather(args, request) {
  const { startDate, days } = args
  if (
    !located(args) ||
    !Number.isInteger(days) ||
    !inRange(days, 1, 7) ||
    (startDate != null && !dateOk(startDate))
  )
    return problem('请提供有效坐标、当地日期（YYYY-MM-DD）和 1–7 天的范围。')
  const result = await forecast(args, request)
  if (!result) return problem('天气查询过于频繁，请稍后重试。')
  const { daily, timezone } = result
  const index = startDate == null ? 0 : daily.time.indexOf(startDate)
  if (index < 0)
    return problem(
      '无该日期的天气预报。可查询范围为 ' +
        daily.time[0] +
        ' 至 ' +
        daily.time.at(-1) +
        '，请勿推断其他日期的天气。',
    )
  const predictions = []
  for (let i = index; i < Math.min(index + days, daily.time.length); i++) {
    const item = { date: daily.time[i] }
    const max = daily.temperature_2m_max?.[i],
      min = daily.temperature_2m_min?.[i]
    const chance = daily.precipitation_probability_max?.[i],
      code = daily.weather_code?.[i]
    if (inRange(max, -100, 75)) item.highC = max
    if (inRange(min, -100, 75)) item.lowC = min
    if (inRange(chance, 0, 100)) item.maxPrecipitationProbabilityPercent = chance
    if (Number.isInteger(code) && inRange(code, 0, 99)) item.wmoCode = code
    if (Object.keys(item).length > 1) predictions.push(item)
  }
  if (!predictions.length) return problem('该时段暂无可用天气预报。')
  return {
    data: { timezone, forecast: predictions, partial: predictions.length !== days },
    source: { title: 'Open-Meteo 天气预报（CC BY 4.0）', url: 'https://open-meteo.com/' },
  }
}

export async function runTravelTool(name, args, { userId, signal, request = fetch } = {}) {
  signal?.throwIfAborted()
  if (!args || typeof args !== 'object' || Array.isArray(args)) return problem('工具参数无效。')
  try {
    let result
    if (name === 'search_places') result = await places(args, userId, request)
    else if (name === 'calculate_route') result = route(args)
    else if (name === 'get_weather') result = await weather(args, request)
    else return problem('未知旅行工具。')
    signal?.throwIfAborted()
    return result
  } catch {
    signal?.throwIfAborted()
    return problem('工具暂时无法取得数据，请勿编造结果。')
  }
}
