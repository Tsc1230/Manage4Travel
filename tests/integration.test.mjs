import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { AgentError } from '../agent.mjs'
import { createMail } from '../mail.mjs'
import { createRoamServer } from '../server.mjs'

const account = { username: '小林', password: 'travel-test-01' }
const inviteCode = 'private-site'
const trip = {
  id: 'day',
  title: '京都',
  start: '2027-04-03',
  cover: 'spring',
  days: [{ stops: [] }],
  destination: { name: '京都', address: '日本', lat: 35, lng: 135 },
  checklist: [],
}

async function fixture(t, agent = async () => assert.fail('unexpected AI call')) {
  const dataDir = await mkdtemp(join(tmpdir(), 'roam-integration-'))
  const outbox = []
  const transport = () => ({
    verify: async () => true,
    sendMail: async (m) => {
      outbox.push(m)
      return { rejected: [] }
    },
  })
  const publicUrl = 'https://trip.example'
  const server = createRoamServer({
    dataDir,
    inviteCode,
    agent,
    transport,
    publicUrl,
    mailWorker: false,
    secureCookie: false,
    trustProxy: false,
  })
  const db = new DatabaseSync(join(dataDir, 'roam.sqlite'))
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  // Provision one local administrator session before the HTTP listener starts.
  const token = randomBytes(32).toString('base64url')
  db.exec(
    "INSERT INTO users(id,username,name_key,salt,hash,admin) VALUES(1,'Owner','owner',randomblob(16),randomblob(32),1)",
  )
  db.prepare('INSERT INTO sessions(digest,owner,expires) VALUES(?,1,?)').run(
    createHash('sha256').update(token).digest('hex'),
    Date.now() + 60000,
  )
  const owner = 'roam_session=' + token
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  async function api(cookie, method, path, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    })
    const data = await response.json()
    assert.ok(
      [status].flat().includes(response.status),
      method + ' ' + path + ' ' + response.status + ' ' + (data.error || ''),
    )
    return { ...data, status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] }
  }
  // Drain the same persisted queue on demand, without real SMTP traffic or timers.
  const { deliver } = createMail(db, { dataDir, publicUrl, transport, ApiError: Error, audit: () => {} })
  return {
    api,
    owner,
    deliver,
    outbox,
    register: () => api('', 'POST', 'register', { ...account, inviteCode }),
  }
}

test('邮件邀请可预览、一次性注册并加入行程；两人同时保存时仅一个版本生效', async (t) => {
  const { api, owner, deliver, outbox } = await fixture(t)
  await api(owner, 'POST', 'admin/mail', { provider: 'qq', email: 'sender@example.com', pass: 'mock-only' })
  const saved = await api(owner, 'PUT', 'trips/day', trip)
  const email = 'lin@example.com'
  const sent = await api(owner, 'POST', 'trips/day/invite', { role: 'editor', email })
  assert.equal(sent.channel, 'email')
  assert.equal(sent.token, undefined)
  await deliver()
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].to.address, email)
  const inviteToken = outbox[0].text.match(/https:\/\/trip\.example\/#invite=([\w-]+)/)[1]
  const preview = await api('', 'POST', 'invitations/preview', { token: inviteToken })
  assert.equal(preview.email, 'l***@example.com')
  assert.equal(preview.title, trip.title)
  await api('', 'POST', 'register', account, 403)
  const friend = await api('', 'POST', 'register', { ...account, inviteToken })
  assert.equal(friend.user.email, email)
  assert.equal(friend.tripId, 'shared_1_day')
  await api('', 'POST', 'register', { ...account, username: '另一位', inviteToken }, 410)
  await api(friend.cookie, 'POST', 'invitations/accept', { token: inviteToken }, 410)
  const path = 'trips/' + friend.tripId
  const remote = await api(friend.cookie, 'GET', path)
  assert.equal(remote.trip.role, 'editor')
  const results = await Promise.all([
    api(owner, 'PUT', 'trips/day', { ...saved.trip, title: '东山' }, [200, 409]),
    api(friend.cookie, 'PUT', path, { ...remote.trip, title: '岚山' }, [200, 409]),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const latest = (await api(owner, 'GET', 'trips/day')).trip
  assert.equal(latest.version, 2)
  assert.equal(latest.title, results.find((r) => r.status === 200).trip.title)
  assert.equal((await api(friend.cookie, 'GET', path)).trip.title, latest.title)
})

test('请求进行中即占用额度，失败退还、成功扣款，全站上限拦截后续请求', async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const { api, owner, register } = await fixture(t, async (_, body) => {
    if (body.kind === 'chat') return { reply: '收到', changes: [] }
    entered.resolve()
    await release.promise
    throw new AgentError(502, '模拟上游失败')
  })
  const { cookie, user } = await register()
  await api(owner, 'POST', 'admin/members/' + user.id, { limit: 3 })
  const pending = api(cookie, 'POST', 'agent', { kind: 'guide' }, 502)
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('agent did not start'))])
    assert.equal((await api(cookie, 'GET', 'quota')).available, 0)
    await api(cookie, 'POST', 'agent', { kind: 'chat' }, 429)
  } finally {
    release.resolve()
    await pending
  }
  assert.equal((await api(cookie, 'GET', 'quota')).used, 0)
  await api(cookie, 'POST', 'agent', { kind: 'chat' })
  assert.equal((await api(cookie, 'GET', 'quota')).used, 1)
  const dashboard = await api(owner, 'POST', 'admin/settings', { limit: 1 })
  assert.deepEqual(
    dashboard.usage.map((row) => row.status),
    ['charged', 'refunded'],
  )
  await api(cookie, 'POST', 'agent', { kind: 'chat' }, 429)
})

test('停用账号撤销现有会话并拒绝再次登录，恢复后需重新登录', async (t) => {
  const { api, owner, register } = await fixture(t)
  const { cookie, user } = await register()
  const path = 'admin/members/' + user.id
  await api(cookie, 'POST', path, { limit: 100 }, 403)
  await api(owner, 'POST', path, { disabled: true })
  await api(cookie, 'GET', 'trips', undefined, 401)
  await api('', 'POST', 'login', account, 403)
  await api(owner, 'POST', path, { disabled: false })
  assert.equal((await api(cookie, 'GET', 'session')).user, null)
  assert.equal((await api('', 'POST', 'login', account)).user.id, user.id)
})
