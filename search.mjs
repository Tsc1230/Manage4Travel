import { localSearch } from './places.mjs'

const regionNames = new Intl.DisplayNames('zh-Hans', { type: 'region' })

function photonPlace({ properties: p, geometry }) {
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates) || !p) return
  const [lng, lat] = geometry.coordinates
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) return
  const street = [p.street, p.housenumber].filter(Boolean).join(' ')
  const name = p.name || street
  if (typeof name !== 'string' || !name.trim()) return
  const country = /^[A-Z]{2}$/.test(p.countrycode) ? regionNames.of(p.countrycode) : p.country
  const parts = [country, p.state, p.city, p.district, street].filter((part) => part && part !== name)
  return { name: name.slice(0, 120), address: [...new Set(parts)].join(' · ').slice(0, 250), lat, lng }
}

async function fetchPlaces(url, request) {
  const res = await request(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: { Accept: 'application/json', 'User-Agent': 'MantuTripPlanner/1.0' },
  })
  if (!res.ok) throw new Error('Photon unavailable')
  const data = await res.json()
  return data.features.map(photonPlace).filter(Boolean)
}

// Limit uncached requests to the public service, and share pending lookups.
const cache = new Map()
const clients = new Map()
let resetAt = 0
let requests = 0

async function remoteSearch(query, near, ip, request) {
  const url = new URL(process.env.PHOTON_URL || 'https://photon.komoot.io/api/')
  url.search = new URLSearchParams({ q: query, limit: '8', lang: 'default', ...near })
  const key = url.href
  const now = Date.now()
  const cached = cache.get(key)
  if (cached?.until > now) return cached.promise
  if (now >= resetAt) {
    clients.clear()
    resetAt = now + 60_000
    requests = 0
  }
  const count = clients.get(ip) || 0
  if (count >= 24 || requests >= 48) return null
  clients.set(ip, count + 1)
  requests++
  if (cache.size >= 512) cache.delete(cache.keys().next().value)
  const promise = fetchPlaces(url, request)
  cache.set(key, { promise, until: now + 6 * 3600_000 })
  try {
    return await promise
  } catch (error) {
    cache.delete(key)
    throw error
  }
}

export async function handleSearch(req, res, url, ip = req.socket.remoteAddress) {
  const { status, body } = await lookupPlaces(url.searchParams, ip)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

// Both the map and the assistant use the same validation, ranking, cache and limits.
export async function lookupPlaces(params, ip, request = fetch) {
  const reply = (status, body, photon = false) => ({ status, body, photon })
  const query = (params.get('q') || '').trim().replace(/\s+/g, ' ')
  if (!query || query.length > 100) return reply(400, { error: '请输入 1 至 100 个字符的地点名称' })
  let near = {}
  if (params.has('lat') || params.has('lng')) {
    const lat = Number(params.get('lat'))
    const lng = Number(params.get('lng'))
    if (
      !params.get('lat')?.trim() ||
      !params.get('lng')?.trim() ||
      !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)
    ) {
      return reply(400, { error: '请提供有效的经纬度' })
    }
    // Approximate focus is sufficient for ranking and reduces cache fragmentation.
    near = { lat: lat.toFixed(2), lon: lng.toFixed(2), zoom: '10', location_bias_scale: '0.8' }
  }

  const { matches, exact } = localSearch(query)
  if (exact || query.length < 2) return reply(200, { results: matches })
  try {
    const remote = await remoteSearch(query, near, ip, request)
    if (!remote && !matches.length) return reply(429, { error: '搜索过于频繁，请稍后重试或直接在地图选点' })
    const results = matches.slice(0, 4)
    for (const place of remote || []) {
      if (
        results.some(
          (p) =>
            p.name === place.name && Math.abs(p.lat - place.lat) < 0.002 && Math.abs(p.lng - place.lng) < 0.002,
        )
      )
        continue
      results.push(place)
      if (results.length === 8) break
    }
    return reply(200, { results }, !!remote?.length)
  } catch {
    if (matches.length) return reply(200, { results: matches })
    return reply(503, { error: '地点搜索暂时不可用，可以直接在地图选点' })
  }
}
