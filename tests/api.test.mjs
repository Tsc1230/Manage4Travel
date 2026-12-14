import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRoamServer } from '../server.mjs'

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'roam-test-'))
  const dataDir = join(root, 'data')
  const distDir = join(root, 'dist')
  await mkdir(distDir)
  await writeFile(join(distDir, 'index.html'), '<!doctype html><title>Roam</title>')
  let server
  async function restart() {
    if (server) await new Promise((resolve) => server.close(resolve))
    server = createRoamServer({
      dataDir,
      distDir,
      trustProxy: false,
      secureCookie: false,
      inviteCode: '',
      ...options,
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  await restart()
  function request(path, init) {
    return fetch('http://127.0.0.1:' + server.address().port + path, init)
  }
  async function api(method, path, { body, cookie, headers, status = 200 } = {}) {
    const response = await request('/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, status, method + ' ' + path + ' ' + (result.error || ''))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    if (status >= 400) assert.ok(result.error)
    const setCookie = response.headers.get('set-cookie')
    return { ...result, setCookie, cookie: setCookie?.split(';')[0] }
  }
  return { api, request, restart }
}

const account = { username: '旅行者_A', password: '湖边的早晨2026' }
const makeTrip = (id) => ({
  id,
  title: '春日之旅',
  updatedAt: 0,
  days: [{ stops: [{ name: '清水寺', lat: 34.995, lng: 135.785 }] }],
})

test('登录状态、修改密码和退出登录', async (t) => {
  const { api } = await fixture(t)
  const guest = await api('GET', 'session')
  assert.equal(guest.user, null)
  assert.equal(guest.inviteRequired, false)
  await api('GET', 'trips', { status: 401 })
  await api('POST', 'register', { body: { ...account, password: '太短' }, status: 400 })
  const a = await api('POST', 'register', { body: account })
  assert.deepEqual(Object.keys(a.user).sort(), ['admin', 'email', 'id', 'username'])
  assert.match(a.setCookie, /HttpOnly/)
  assert.match(a.setCookie, /SameSite=Lax/)
  const lower = { ...account, username: account.username.toLowerCase() }
  await api('POST', 'register', { body: lower, status: 409 })
  const b = await api('POST', 'login', { body: lower })
  assert.deepEqual(b.user, a.user)
  const newPassword = '新密码Test2027'
  await api('POST', 'password', {
    cookie: b.cookie,
    body: { currentPassword: newPassword, newPassword },
    status: 401,
  })
  const rotated = await api('POST', 'password', {
    cookie: b.cookie,
    body: { currentPassword: account.password, newPassword },
  })
  assert.notEqual(rotated.cookie, b.cookie)
  for (const cookie of [a.cookie, b.cookie]) await api('GET', 'trips', { cookie, status: 401 })
  await api('GET', 'trips', { cookie: rotated.cookie })
  await api('POST', 'login', { body: account, status: 401 })
  const c = await api('POST', 'login', { body: { ...account, password: newPassword } })
  await api('POST', 'logout', { cookie: c.cookie })
  assert.equal((await api('GET', 'session', { cookie: c.cookie })).user, null)
})

test('行程按账号隔离，修改、持久化和删除互不影响', async (t) => {
  const { api, restart } = await fixture(t)
  const { cookie } = await api('POST', 'register', { body: account })
  const second = await api('POST', 'register', { body: { ...account, username: 'Another+User@example.com' } })
  const trip = makeTrip('my-trip_1')
  const path = 'trips/' + trip.id
  await api('PUT', path, { body: trip, status: 401 })
  const headers = { 'x-roam-user': String(second.user.id) }
  await api('PUT', path, { cookie, headers, body: trip, status: 409 })
  await api('GET', 'trips', { cookie, headers, status: 409 })
  await api('GET', 'trips', { cookie: second.cookie, headers })
  await api('PUT', path, { cookie, body: { ...trip, days: [{}] }, status: 400 })
  await api('PUT', path, { cookie, body: makeTrip('different'), status: 400 })
  await api('PUT', path, { cookie, body: { ...trip, notes: 'X'.repeat(1024 * 1024) }, status: 413 })
  await api('PUT', path, { cookie, body: trip })
  assert.deepEqual((await api('GET', 'trips', second)).trips, [])
  await api('PUT', path, { cookie: second.cookie, body: { ...trip, title: '另一人的旅行' } })
  await api('PUT', 'trips/2027', { cookie, body: makeTrip('2027') })
  const saved = await api('PUT', path, { cookie, body: { ...trip, title: '新标题' } })
  assert.ok(saved.trip.updatedAt > 0)
  assert.deepEqual(saved.trip.days, trip.days)
  await restart()
  const { trips } = await api('GET', 'trips', { cookie })
  assert.deepEqual(
    trips.map((v) => v.id),
    [trip.id, '2027'],
  )
  assert.deepEqual(trips[0], saved.trip)
  await api('DELETE', path, second)
  assert.deepEqual((await api('GET', 'trips', second)).trips, [])
  assert.deepEqual((await api('GET', 'trips', { cookie })).trips, trips)
  await api('DELETE', path, { cookie })
  assert.equal((await api('GET', 'trips', { cookie })).trips.length, 1)
})

test('邀请注册、来源校验和反向代理 HTTPS Cookie', async (t) => {
  const { api } = await fixture(t, { inviteCode: 'invite', trustProxy: true })
  assert.equal((await api('GET', 'session')).inviteRequired, true)
  await api('POST', 'register', { body: account, status: 403 })
  const headers = { 'x-forwarded-proto': 'https' }
  const body = { ...account, inviteCode: 'invite' }
  await api('POST', 'register', { headers: { ...headers, origin: 'https://other.example' }, body, status: 403 })
  const a = await api('POST', 'register', { headers, body })
  assert.match(a.setCookie, /^__Host-roam=.*; Secure/)
  assert.deepEqual((await api('GET', 'session', { headers, cookie: a.cookie })).user, a.user)
  await api('POST', 'login', { headers, body: account })
})

test('限制高频验证邀请码的请求', async (t) => {
  const { api } = await fixture(t, { inviteCode: 'invite' })
  for (let i = 0; i < 30; i++) await api('POST', 'register', { body: account, status: 403 })
  await api('POST', 'register', { body: account, status: 429 })
})

test('静态页面回退、资源缺失和健康检查', async (t) => {
  const { api, request } = await fixture(t)
  assert.equal((await api('GET', 'health')).ok, true)
  const home = await request('/')
  assert.equal(home.status, 200)
  assert.match(home.headers.get('content-security-policy'), /worker-src 'self' blob:/)
  const page = await request('/trip/demo', { headers: { accept: 'text/html' } })
  assert.equal(await page.text(), await home.text())
  assert.equal((await request('/assets/missing.js')).status, 404)
  assert.equal((await request('/data/roam.sqlite')).status, 404)
})

test('条件同步返回空的 304，空列表、内容变化、账号切换和退出均重新鉴权', async (t) => {
  const { api, request } = await fixture(t)
  const first = await api('POST', 'register', { body: account })
  const second = await api('POST', 'register', { body: { ...account, username: '旅行者_B' } })
  async function poll(user, tag = '', status = 200) {
    const headers = { cookie: user.cookie, 'X-Roam-User': String(user.user.id) }
    if (tag) headers['If-None-Match'] = tag
    const response = await request('/api/sync', { headers })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const etag = response.headers.get('etag')
    if (status === 304) {
      assert.equal(etag, tag)
      assert.equal(await response.text(), '')
    } else {
      const data = await response.json()
      if (status === 200) {
        assert.match(etag, /^W\/"[a-f0-9]{64}"$/)
        assert.notEqual(etag, tag)
        return { ...data, etag }
      }
      assert.equal(etag, null)
      assert.ok(data.error)
    }
  }
  const empty = await poll(first)
  assert.deepEqual(empty.trips, [])
  assert.deepEqual(empty.invitations, [])
  await poll(first, empty.etag, 304)
  const other = await poll(second, empty.etag)
  assert.deepEqual(other.trips, [])
  await poll({ user: first.user, cookie: second.cookie }, empty.etag, 409)
  const body = makeTrip('test')
  const saved = await api('PUT', 'trips/test', { cookie: first.cookie, body })
  const full = await poll(first, empty.etag)
  assert.deepEqual(full.trips, [saved.trip])
  await poll(first, full.etag, 304)
  await poll(second, other.etag, 304)
  await api('DELETE', 'trips/test', first)
  assert.deepEqual((await poll(first, full.etag)).trips, [])
  await api('POST', 'logout', first)
  await poll(first, empty.etag, 409)
  await api('GET', 'sync', { cookie: first.cookie, headers: { 'If-None-Match': empty.etag }, status: 401 })
})

test('新建旅行带封面，登录鉴权读取，重启可见，撤换后原地址失效', async (t) => {
  const { api, request, restart } = await fixture(t)
  const { cookie } = await api('POST', 'register', { body: account })
  const other = await api('POST', 'register', { body: { ...account, username: '示例成员' } })
  const image = readFileSync(new URL('../public/photos/inari.jpg', import.meta.url))
  const path = 'trips/custom'
  const draft = makeTrip('custom')
  await api('PUT', path, { cookie, body: { ...draft, cover: 'data:image/jpeg;base64,AA==' }, status: 400 })
  const { trip } = await api('PUT', path, {
    cookie,
    body: { ...draft, cover: 'data:image/jpeg;base64,' + image.toString('base64') },
  })
  await restart()
  const src = 'covers/' + trip.cover
  await api('GET', src, { status: 401 })
  await api('GET', src, { cookie: other.cookie, status: 404 })
  const file = await request('/api/' + src, { headers: { cookie } })
  assert.equal(file.status, 200)
  assert.equal(file.headers.get('content-type'), 'image/jpeg')
  assert.equal(file.headers.get('cache-control'), 'no-store')
  assert.equal(file.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(image))
  await api('PUT', path, { cookie, body: { ...trip, cover: 'kyoto' } })
  await api('GET', src, { cookie, status: 404 })
})
