// Repeat a typical collaborative poll against a disposable SQLite DB, over loopback.
// Measure the complete round trip, including fetch and client-side JSON parsing.
// "bytes" counts uncompressed response bodies only. No external services are used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRoamServer } from '../server.mjs'

const dataDir = await mkdtemp(join(tmpdir(), 'mantu-sync-'))
const server = createRoamServer({
  dataDir,
  secureCookie: false,
  trustProxy: false,
  inviteCode: '',
  mailWorker: false,
})
const db = new DatabaseSync(join(dataDir, 'roam.sqlite'))
const count = 12
const samples = 40

function seed() {
  const place = { name: '示例公园', address: '示例路', lat: 35, lng: 135 }
  const stops = Array.from({ length: 5 }, (_, s) => ({
    ...place,
    mode: 'walk',
    note: '',
    start: '',
    end: '',
    guide: {
      text: '沿湖边步道前往博物馆，参观后回到公园。'.repeat(30),
      sources: [{ title: '示例攻略', url: 'https://example.org' }],
      xiaohongshuUrl: 'https://www.xiaohongshu.com/',
      createdAt: 1000,
    },
    id: String(s),
  }))
  const days = Array.from({ length: 7 }, (_, d) => ({
    stops: stops.map((s) => ({ ...s, id: d + '-' + s.id })),
  }))
  const insert = db.prepare('INSERT INTO trips(owner,id,updated,json) VALUES(?,?,?,?)')
  for (let i = 1; i <= count; i++) {
    const trip = {
      id: String(i),
      title: '湖边漫步 ' + i,
      start: '2027-04-03',
      destination: place,
      cover: 'spring',
      checklist: [],
      days,
    }
    insert.run(i === count ? 2 : 1, trip.id, i, JSON.stringify(trip))
  }
  db.prepare("INSERT INTO trip_members(owner,trip_id,member,role) VALUES(2,?,1,'editor')").run(String(count))
}

async function measure(label, run) {
  for (let i = 0; i < 5; i++) await run()
  const elapsed = []
  let bytes = 0
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    bytes += await run()
    elapsed.push(performance.now() - start)
  }
  elapsed.sort((a, b) => a - b)
  const percentile = (q) => elapsed[Math.ceil(samples * q) - 1].toFixed(2)
  console.log(label, {
    samples,
    bytesPerPoll: bytes / samples,
    p50ms: percentile(0.5),
    p95ms: percentile(0.95),
  })
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/api/'
  const register = async (username) => {
    const res = await fetch(url + 'register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: randomUUID() }),
    })
    assert.equal(res.status, 200)
    await res.json()
    return res.headers.get('set-cookie').split(';')[0]
  }
  const cookie = await register('test-one')
  await register('test-two')
  seed()
  async function read(path, etag) {
    const headers = { cookie, 'X-Roam-User': '1' }
    if (etag) headers['If-None-Match'] = etag
    const res = await fetch(url + path, { headers })
    const raw = await res.text()
    assert.equal(res.status, etag ? 304 : 200)
    if (etag) assert.equal(raw, '')
    return { data: raw ? JSON.parse(raw) : null, bytes: Buffer.byteLength(raw), tag: res.headers.get('etag') }
  }
  console.log('Local SQLite fixture:', count, 'trips including 1 shared, 7 days × 5 stops each')
  await measure('Full GET /trips + /invitations', async () => {
    const [a, b] = await Promise.all([read('trips'), read('invitations')])
    assert.equal(a.data.trips.length, count)
    assert.deepEqual(b.data.invitations, [])
    return a.bytes + b.bytes
  })
  if (!process.argv.includes('--legacy')) {
    const { data, tag } = await read('sync')
    assert.ok(tag)
    assert.deepEqual(data, { ...(await read('trips')).data, ...(await read('invitations')).data })
    await measure('Conditional GET /sync', async () => (await read('sync', tag)).bytes)
  }
} finally {
  await new Promise((done) => server.close(done))
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
