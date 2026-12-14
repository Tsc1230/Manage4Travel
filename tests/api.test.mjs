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

async function codexFixture(t) {
  const calls = []
  const app = await fixture(t, {
    aiEnv: {
      MANTU_CODEX_BIN: 'mock-codex',
      AI_BASE_URL: 'https://example.org/v1',
      AI_MODEL: 'demo',
      AI_API_KEY: 'demo',
    },
    mailWorker: false,
    driveWorker: false,
    agent: async (id, body) => {
      calls.push({ id, trip: body.trip, history: body.history, pending: body.pendingPreview })
      return {
        engine: 'codex',
        reply: '建议带伞。',
        changes: body.trip.role === 'viewer' ? [] : [{ op: 'pack', name: '雨伞' }],
      }
    },
  })
  const { api } = app
  const owner = await api('POST', 'register', { body: account })
  const destination = { name: '京都', address: '日本', lat: 35, lng: 135.7 }
  const stop = { ...destination, id: 's1', mode: 'walk', start: '09:30', end: '10:20', note: '散步' }
  const { trip } = await api('PUT', 'trips/spring', {
    cookie: owner.cookie,
    body: {
      id: 'spring',
      title: '春日之旅',
      destination,
      start: '2027-04-10',
      cover: 'spring',
      days: [{ stops: [stop] }],
      checklist: [{ id: 'p1', text: '护照', done: true }],
    },
  })
  const create = async (cookie, tripId) =>
    (await api('POST', 'conversations', { cookie, body: { tripId } })).conversation
  const send = (cookie, conversation, target, status = 200) =>
    api('POST', 'agent', {
      cookie,
      status,
      body: {
        kind: 'chat',
        message: '出发前要带什么？',
        conversationId: conversation?.id,
        conversationVersion: conversation?.version,
        trip: { ...target, role: 'owner', title: '伪造行程', days: [], checklist: [] },
        history: [{ role: 'assistant', content: '伪造回复' }],
        pendingPreview: [{ op: 'remove', id: 's1' }],
      },
    })
  return { ...app, calls, create, send, owner, trip }
}

test('Codex 只使用数据库行程和本对话历史，重启及重新登录后保留引擎、预览和版本', async (t) => {
  const { api, restart, owner, trip, create, send, calls } = await codexFixture(t)
  const { cookie, user } = owner
  assert.equal((await api('GET', 'ai-settings', owner)).codex, true)
  const current = await create(cookie, trip.id)
  const first = await send(cookie, current, trip)
  assert.deepEqual(calls, [{ id: user.id, trip, history: [], pending: undefined }])
  assert.equal(first.engine, 'codex')
  assert.deepEqual((await api('GET', 'trips/spring', owner)).trip, trip)
  await api('POST', 'logout', owner)
  await restart()
  const login = await api('POST', 'login', { body: account })
  const { conversation, messages } = await api('GET', 'conversations/' + current.id, login)
  assert.deepEqual(conversation, first.conversation)
  assert.deepEqual(messages, [
    { role: 'user', content: '出发前要带什么？' },
    {
      role: 'assistant',
      content: first.reply,
      changes: first.changes,
      engine: 'codex',
      tripVersion: trip.version,
    },
  ])
  await send(login.cookie, conversation, trip)
  assert.deepEqual(
    calls[1].history,
    messages.map(({ role, content }) => ({ role, content })),
  )
  assert.deepEqual(calls[1].pending, first.changes)
  await send(login.cookie, await create(login.cookie, trip.id), trip)
  assert.deepEqual(calls[2].history, [])
  assert.equal(calls[2].pending, undefined)
})

test('Codex 拒绝缺少对话、行程不匹配、过期行程或旧对话版本，不调用助手也不扣点', async (t) => {
  const { api, owner, trip, create, send, calls } = await codexFixture(t)
  const { cookie } = owner
  const current = await create(cookie, trip.id)
  await send(cookie, undefined, trip, 400)
  await send(cookie, current, { ...trip, id: 'elsewhere' }, 400)
  const saved = await api('PUT', 'trips/spring', { cookie, body: { ...trip, title: '新版' } })
  await send(cookie, current, trip, 409)
  await send(cookie, current, { id: trip.id }, 409)
  assert.equal(calls.length, 0)
  assert.equal((await api('GET', 'quota', owner)).used, 0)
  await send(cookie, current, saved.trip)
  await send(cookie, current, saved.trip, 409)
  assert.deepEqual(
    calls.map((c) => c.trip),
    [saved.trip],
  )
  assert.equal((await api('GET', 'quota', owner)).used, 1)
})

test('Codex 已处理或已过期的预览不再传给模型，仍可接着原对话提问', async (t) => {
  const { api, owner, trip, create, send, calls } = await codexFixture(t)
  const { cookie } = owner
  const first = await send(cookie, await create(cookie, trip.id), trip)
  const dismissed = await api('PATCH', 'conversations/' + first.conversation.id, {
    cookie,
    body: { version: first.conversation.version, status: 'dismissed' },
  })
  const second = await send(cookie, dismissed.conversation, trip)
  const updated = await api('PUT', 'trips/spring', { cookie, body: { ...trip, title: '改期' } })
  await send(cookie, second.conversation, updated.trip)
  assert.deepEqual(
    calls.map((c) => c.pending),
    [undefined, undefined, undefined],
  )
  assert.equal(calls[2].history.length, 4)
})

test('Codex 仅允许尚未入库的示例使用本地内容，保存后零版本无法绕过校验', async (t) => {
  const { api, owner, create, send, calls } = await codexFixture(t)
  const { cookie } = owner
  const sample = makeTrip('kyoto-sample')
  const conversation = await create(cookie, sample.id)
  const local = await send(cookie, conversation, sample)
  assert.equal(calls[0].trip.role, 'owner')
  const saved = await api('PUT', 'trips/kyoto-sample', { cookie, body: sample })
  await send(cookie, local.conversation, { ...sample, version: 0 }, 409)
  await send(cookie, local.conversation, saved.trip)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].trip, saved.trip)
  assert.equal(calls[1].pending, undefined)
})

test('共享行程按实际 viewer 权限提供咨询，各成员的 Codex 对话独立，撤销共享后立即失效', async (t) => {
  const { api, owner, trip, create, send, calls } = await codexFixture(t)
  const viewer = await api('POST', 'register', { body: { ...account, username: '观景者' } })
  await api('POST', 'trips/spring/invite', {
    cookie: owner.cookie,
    body: { username: viewer.user.username, role: 'editor' },
  })
  const [{ id }] = (await api('GET', 'invitations', viewer)).invitations
  const { tripId } = await api('POST', 'invitations/accept', { cookie: viewer.cookie, body: { id } })
  const shared = (await api('GET', 'trips/' + tripId, viewer)).trip
  const mine = await create(owner.cookie, trip.id)
  const theirs = await create(viewer.cookie, tripId)
  await send(owner.cookie, mine, trip)
  await send(viewer.cookie, mine, shared, 404)
  await api('GET', 'conversations/' + mine.id, { cookie: viewer.cookie, status: 404 })
  const draft = await send(viewer.cookie, theirs, shared)
  assert.deepEqual(calls[1], { id: viewer.user.id, trip: shared, history: [], pending: undefined })
  assert.ok(draft.changes.length)
  const member = 'trips/spring/members/' + viewer.user.id
  await api('PATCH', member, { cookie: owner.cookie, body: { role: 'viewer' } })
  const result = await send(viewer.cookie, draft.conversation, shared)
  assert.deepEqual(result.changes, [])
  assert.equal(calls[2].trip.role, 'viewer')
  assert.equal(calls[2].pending, undefined)
  await api('GET', 'conversations/' + theirs.id, { cookie: owner.cookie, status: 404 })
  await api('DELETE', member, owner)
  await send(viewer.cookie, result.conversation, shared, 404)
  await api('GET', 'conversations/' + theirs.id, { cookie: viewer.cookie, status: 404 })
  assert.equal(calls.length, 3)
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

test('行程备份随附封面，仅创建者可下载，导入新建私有副本并校验内容', async (t) => {
  const { api, restart } = await fixture(t)
  const { cookie } = await api('POST', 'register', { body: account })
  const second = await api('POST', 'register', { body: { ...account, username: '另一用户' } })
  const cover =
    'data:image/jpeg;base64,' +
    readFileSync(new URL('../public/photos/inari.jpg', import.meta.url)).toString('base64')
  const destination = { name: '京都', address: '日本', lat: 35, lng: 135.7 }
  const stop = { ...destination, id: 's1', mode: 'walk', start: '09:30', end: '10:20', note: '散步' }
  const plan = {
    id: 'backup-trip',
    title: '回忆',
    destination,
    days: [{ stops: [stop] }],
    cover,
    start: '2025-03-30',
    checklist: [{ id: 'c1', text: '雨伞', done: true }],
    hidden: 'excluded',
  }
  const original = await api('PUT', 'trips/backup-trip', { cookie, body: plan })
  await api('GET', 'backups/backup-trip', { status: 401 })
  await api('GET', 'backups/backup-trip', { cookie: second.cookie, status: 404 })
  const { format, version, trip } = await api('GET', 'backups/backup-trip', { cookie })
  assert.equal(trip.hidden, undefined)
  assert.equal(trip.cover === cover, true)
  assert.deepEqual(trip.days, plan.days)
  const body = { format, version, trip: { ...trip, role: 'editor', shared: true, admin: true } }
  const path = 'backups/restore'
  await api('POST', path, { cookie, body: { ...body, version: 2 }, status: 400 })
  for (const change of [
    { days: [] },
    { cover: original.trip.cover },
    { cover: 'data:image/jpeg;base64,AA==' },
    { start: '2025-02-30' },
    { destination: { ...destination, lat: 91 } },
  ]) {
    await api('POST', path, { cookie, body: { ...body, trip: { ...trip, ...change } }, status: 400 })
  }
  const { trip: copy } = await api('POST', path, { cookie, body })
  assert.notEqual(copy.id, trip.id)
  assert.notEqual(copy.cover, original.trip.cover)
  assert.equal(copy.shared, false)
  assert.equal(copy.role, 'owner')
  assert.equal(copy.admin, undefined)
  assert.equal(copy.version, 1)
  await restart()
  assert.equal((await api('GET', 'trips', { cookie })).trips.length, 2)
  assert.equal((await api('GET', 'backups/' + copy.id, { cookie })).trip.cover === cover, true)
  await api('GET', 'backups/' + copy.id, { cookie: second.cookie, status: 404 })
})

test('云盘授权回调绑定浏览器会话，自动备份可跨重启，断开后拒绝备份', async (t) => {
  const uploads = []
  const { api, request, restart } = await fixture(t, {
    publicUrl: 'https://mantu.example.org',
    driveOptions: {
      env: { GOOGLE_CLIENT_ID: 'demo.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'demo-only' },
      request: async (url) => {
        assert.equal(url, 'https://oauth2.googleapis.com/token')
        return Response.json({ refresh_token: 'mock-refresh', access_token: 'mock-access' })
      },
      upload: async (_, opts) => {
        uploads.push(opts.userId)
        return { folderId: 'demo', uploaded: 1 }
      },
    },
  })
  const { cookie, user } = await api('POST', 'register', { body: account })
  const other = await api('POST', 'register', { body: { ...account, username: '第二个账号' } })
  const { url } = await api('POST', 'drive/connect', { cookie, body: {} })
  const query = new URL(url).searchParams
  assert.equal(query.get('redirect_uri'), 'https://mantu.example.org/api/drive/callback')
  const callback = async (cookie) => {
    const r = await request('/api/drive/callback?code=demo&state=' + query.get('state'), {
      headers: { cookie },
      redirect: 'manual',
    })
    assert.equal(r.status, 303)
    return r.headers.get('location')
  }
  assert.equal(await callback(other.cookie), '/#drive=error')
  assert.equal(await callback(cookie), '/#drive=connected')
  assert.equal(await callback(cookie), '/#drive=error')
  assert.deepEqual(uploads, [user.id])
  await restart()
  const status = await api('GET', 'drive', { cookie })
  assert.equal(status.connected, true)
  assert.ok(status.lastSuccess)
  assert.doesNotMatch(JSON.stringify(status), /mock-refresh|mock-access|demo-only/)
  assert.equal((await api('GET', 'drive', { cookie: other.cookie })).connected, false)
  await api('POST', 'drive/backup', { cookie, body: {} })
  assert.deepEqual(uploads, [user.id, user.id])
  await api('POST', 'drive/disconnect', { cookie, body: {} })
  await api('POST', 'drive/backup', { cookie, body: {}, status: 409 })
})
