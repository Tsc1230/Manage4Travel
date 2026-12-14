import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createSharing } from '../sharing.mjs'

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
const alice = { id: 1, username: 'Alice' }
const bob = { id: 2, username: 'Bob' }
const lin = { id: 3, username: '小林' }
const trip = {
  id: 'kyoto',
  title: '京都之行',
  start: '2027-04-03',
  cover: 'spring',
  destination: { name: '京都', address: '日本', lat: 35, lng: 135 },
  checklist: [],
  days: [
    {
      stops: [
        {
          id: 'x',
          name: '清水寺',
          address: '东山区',
          lat: 35,
          lng: 135,
          note: '',
          start: '09:00',
          end: '10:00',
          mode: 'walk',
        },
      ],
    },
  ],
}
const own = '/api/trips/kyoto'
const shared = '/api/trips/shared_1_kyoto'
const inbox = '/api/invitations'
function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,name_key TEXT UNIQUE,email TEXT UNIQUE,disabled INTEGER DEFAULT 0);
    INSERT INTO users(id,username,name_key,email) VALUES
      (1,'Alice','alice','alice@example.com'),(2,'Bob','bob','bob@example.com'),(3,'小林','小林',NULL);
    CREATE TABLE trips(owner INTEGER REFERENCES users(id) ON DELETE CASCADE,id TEXT,updated INTEGER,json TEXT,
      PRIMARY KEY(owner,id));`)
  const mail = []
  const settings = {
    ApiError,
    publicUrl: 'https://trip.example.com',
    mailReady: () => true,
    enqueue: (m) => mail.push(m),
    ...options,
  }
  const app = createSharing(db, settings)
  const call = (user, method, path, body) => app.handle({ method, path, user, body })
  const initial = call(alice, 'PUT', own, trip).trip
  const invite = (fields) => call(alice, 'POST', own + '/invite', { role: 'editor', ...fields })
  const token = () => mail.at(-1).text.match(/#invite=([\w-]+)/)[1]
  return { db, settings, app, mail, call, initial, invite, token }
}

test('用户名邀请须本人确认，同 ID 私人行程不冲突，越权操作被拒绝', (t) => {
  const { call, mail, invite, initial } = fixture(t, { mailReady: () => false })
  assert.equal(initial.version, 1)
  assert.deepEqual(invite({ username: 'BOB' }), { ok: true, channel: 'inbox' })
  assert.equal(mail.length, 0)
  assert.deepEqual(call(bob, 'GET', '/api/trips').trips, [])
  const invitation = call(bob, 'GET', inbox).invitations[0]
  assert.equal(invitation.ownerName, 'Alice')
  assert.throws(() => call(lin, 'POST', inbox + '/accept', { id: invitation.id }), { status: 410 })
  assert.throws(() => call(bob, 'PUT', shared, trip), { status: 404 })
  assert.throws(() => call(alice, 'GET', shared), { status: 404 })
  const { tripId } = call(bob, 'POST', inbox + '/accept', { id: invitation.id })
  assert.equal(tripId, 'shared_1_kyoto')
  assert.throws(() => call(bob, 'POST', inbox + '/accept', { id: invitation.id }), { status: 410 })
  call(bob, 'PUT', own, { ...trip, title: '私人行程' })
  assert.equal(call(bob, 'GET', '/api/trips').trips.length, 2)
  const original = call(bob, 'GET', shared).trip
  assert.equal(original.role, 'editor')
  assert.equal(original.shared, true)
  assert.equal(original.id, tripId)
  const saved = call(bob, 'PUT', shared, {
    ...original,
    title: '京都散步',
    role: 'owner',
    ownerName: 'Bob',
  }).trip
  assert.equal(saved.role, 'editor')
  assert.equal(saved.ownerName, 'Alice')
  assert.equal(saved.editedBy, 'Bob')
  assert.equal(call(alice, 'GET', own).trip.title, '京都散步')
  assert.equal(call(bob, 'GET', own).trip.title, '私人行程')
  assert.throws(() => call(alice, 'PUT', own, initial), { status: 409 })
  assert.throws(() => call(alice, 'PUT', own, trip), { status: 409 })
  assert.throws(() => call(bob, 'DELETE', shared), { status: 403 })
  assert.throws(() => call(bob, 'POST', shared + '/invite', { username: '小林', role: 'editor' }), {
    status: 403,
  })
  assert.throws(() => call(lin, 'GET', shared), { status: 404 })
  assert.throws(() => call(alice, 'PATCH', own + '/members/2', { role: 'owner' }), { status: 400 })
  call(alice, 'PATCH', own + '/members/2', { role: 'viewer' })
  assert.equal(call(bob, 'GET', shared).trip.role, 'viewer')
  assert.throws(() => call(bob, 'PUT', shared, saved), { status: 403 })
  call(alice, 'DELETE', own + '/members/2')
  assert.throws(() => call(bob, 'GET', shared), { status: 404 })
})

test('仅创建者可恢复版本，恢复本身保存为一个新版本，保留最近八版', (t) => {
  const { call, invite, app, token } = fixture(t)
  invite({ email: 'bob@example.com' })
  app.accept(bob, token())
  let current = call(bob, 'GET', shared).trip
  for (let i = 2; i <= 12; i++) current = call(bob, 'PUT', shared, { ...current, title: '京都' + i }).trip
  assert.deepEqual(call(bob, 'GET', shared + '/sharing').history, [])
  const panel = call(alice, 'GET', own + '/sharing')
  assert.deepEqual(
    panel.history.map((h) => h.version),
    [11, 10, 9, 8, 7, 6, 5, 4],
  )
  assert.equal(panel.history[0].editedBy, 'Bob')
  const args = { version: 12, restoreVersion: 10 }
  assert.throws(() => call(bob, 'POST', shared + '/restore', args), { status: 403 })
  assert.throws(() => call(alice, 'POST', own + '/restore', { ...args, version: 1 }), { status: 409 })
  const restored = call(alice, 'POST', own + '/restore', args).trip
  assert.equal(restored.version, 13)
  assert.equal(restored.title, '京都10')
  assert.equal(restored.editedBy, 'Alice')
  assert.equal(call(bob, 'GET', shared).trip.version, 13)
  assert.equal(call(alice, 'GET', own + '/sharing').history[0].version, 12)
  call(bob, 'POST', shared + '/leave', {})
  assert.throws(() => call(bob, 'GET', shared), { status: 404 })
})

test('邮箱只允许正确的账户绑定，令牌一次有效，可在注册事务中回滚', (t) => {
  const { db, call, app, invite, mail, token } = fixture(t)
  assert.deepEqual(invite({ email: 'Lin@EXAMPLE.COM' }), { ok: true, channel: 'email' })
  assert.ok(mail[0].text.includes('https://trip.example.com/#invite='))
  assert.equal(mail[0].to, 'lin@example.com')
  const code = token()
  assert.equal(app.registrationEmail(code), 'lin@example.com')
  const preview = call(null, 'POST', inbox + '/preview', { token: code })
  assert.equal(preview.email, 'l***@example.com')
  assert.equal(preview.title, trip.title)
  assert.ok(!JSON.stringify(call(alice, 'GET', own + '/sharing')).includes(code))
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM trip_invites').get()).includes(code))
  assert.throws(() => app.accept(bob, code), { status: 403 })
  db.exec('BEGIN')
  app.accept(lin, code)
  db.exec('ROLLBACK')
  assert.equal(app.registrationEmail(code), 'lin@example.com')
  const result = call(lin, 'POST', inbox + '/accept', { token: code })
  assert.equal(result.tripId, 'shared_1_kyoto')
  assert.equal(db.prepare('SELECT email FROM users WHERE id=3').get().email, 'lin@example.com')
  assert.throws(() => app.accept(lin, code), { status: 410 })
  assert.throws(() => app.registrationEmail(code), { status: 410 })
  assert.throws(() => call(null, 'POST', inbox + '/preview', { token: code }), { status: 410 })
})

test('已绑定邮箱、撤销、到期和删除都阻止非预期加入', (t) => {
  const { db, call, app, invite, mail, token } = fixture(t)
  invite({ email: 'bob@example.com' })
  const code = token()
  assert.throws(() => app.accept(lin, code), { status: 409 })
  assert.equal(call(bob, 'GET', inbox).invitations.length, 1)
  call(alice, 'DELETE', own + '/invitations/' + mail[0].inviteId)
  assert.throws(() => app.accept(bob, code), { status: 410 })
  invite({ email: 'bob@example.com' })
  db.exec('UPDATE trip_invites SET expires=1')
  assert.throws(() => app.accept(bob, token()), { status: 410 })
  invite({ email: 'bob@example.com' })
  const next = token()
  call(alice, 'DELETE', own)
  assert.throws(() => app.accept(bob, next), { status: 410 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM trip_invites').get().n, 0)
})

test('未配置邮箱时已验证地址走站内邀请，可拒绝；重复邀请受限', (t) => {
  const { call, invite, mail } = fixture(t, { mailReady: () => false })
  assert.throws(() => invite({ email: 'unregistered@example.com' }), { status: 503 })
  for (let i = 0; i < 4; i++) {
    assert.equal(invite({ email: 'bob@example.com' }).channel, 'inbox')
    const { id } = call(bob, 'GET', inbox).invitations[0]
    assert.throws(() => invite({ username: 'bob' }), { status: 409 })
    call(bob, 'POST', inbox + '/decline', { id })
    assert.equal(call(bob, 'GET', inbox).invitations.length, 0)
  }
  assert.throws(() => invite({ username: 'bob' }), { status: 429 })
  assert.equal(mail.length, 0)
})

test('邮件入队失败时回滚所有邀请记录与限流计数', (t) => {
  const { db, invite } = fixture(t, {
    enqueue: () => {
      throw new Error('queue failure')
    },
  })
  assert.throws(() => invite({ email: 'bob@example.com' }), /queue failure/)
  for (const table of ['trip_invites', 'trip_invite_limits']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
  }
})

test('共享写入拒绝不可渲染的行程、重复地点编号及危险的资源链接', (t) => {
  const { app, call, invite, token, settings, db } = fixture(t)
  invite({ email: 'bob@example.com' })
  app.accept(bob, token())
  const original = call(bob, 'GET', shared).trip
  const stop = original.days[0].stops[0]
  for (const fields of [
    { cover: '../escape' },
    { days: [] },
    { start: '2027-02-31' },
    { destination: null },
    { checklist: [null] },
    { days: [{ stops: [stop, stop] }] },
    { days: [{ stops: [{ ...stop, mode: 'bad' }] }] },
    {
      days: [
        {
          stops: [
            {
              ...stop,
              guide: {
                text: 'x',
                sources: [{ title: 'test', url: 'javascript:void(0)' }],
                createdAt: 123,
                xiaohongshuUrl: 'https://www.xiaohongshu.com/',
              },
            },
          ],
        },
      ],
    },
  ])
    assert.throws(() => call(bob, 'PUT', shared, { ...original, ...fields }), { status: 400 })
  const reopened = createSharing(db, settings)
  assert.deepEqual(reopened.handle({ user: bob, method: 'GET', path: shared }).trip, original)
  db.exec('UPDATE users SET disabled=1 WHERE id=1')
  assert.throws(() => call(bob, 'GET', shared), { status: 404 })
})

test('同步校验覆盖邀请创建、过期、收件邮箱、共享权限、行程版本及成员移除', (t) => {
  const { db, app, call, invite, token } = fixture(t)
  const original = app.sync(alice)
  const empty = app.sync(bob)
  const unchanged = (user, previous) => assert.equal(app.sync(user, previous.etag).data, null)
  const changed = (user, previous) => {
    const next = app.sync(user, previous.etag)
    assert.notEqual(next.etag, previous.etag)
    assert.deepEqual(next.data, {
      ...call(user, 'GET', '/api/trips'),
      ...call(user, 'GET', inbox),
    })
    unchanged(user, next)
    return next
  }
  invite({ email: 'bob@example.com' })
  const invited = changed(bob, empty)
  const sharedOwner = changed(alice, original)
  assert.equal(invited.data.invitations[0].title, trip.title)
  assert.equal(sharedOwner.data.trips[0].shared, true)
  db.exec('UPDATE users SET email=NULL WHERE id=2')
  assert.deepEqual(changed(bob, invited).data.invitations, [])
  db.exec("UPDATE users SET email='bob@example.com' WHERE id=2")
  unchanged(bob, invited)
  db.exec('UPDATE trip_invites SET expires=0')
  assert.deepEqual(changed(bob, invited).data.invitations, [])
  assert.equal(changed(alice, sharedOwner).data.trips[0].shared, false)
  invite({ email: 'bob@example.com' })
  app.accept(bob, token())
  const editor = changed(bob, invited)
  assert.equal(editor.data.trips[0].role, 'editor')
  const editedTrip = { ...editor.data.trips[0], title: '京都散步' }
  call(bob, 'PUT', shared, editedTrip)
  const modified = changed(bob, editor)
  assert.equal(modified.data.trips[0].title, editedTrip.title)
  assert.equal(changed(alice, sharedOwner).data.trips[0].editedBy, bob.username)
  call(alice, 'PATCH', own + '/members/2', { role: 'viewer' })
  const viewer = changed(bob, modified)
  assert.equal(viewer.data.trips[0].role, 'viewer')
  db.exec('UPDATE users SET disabled=1 WHERE id=1')
  assert.deepEqual(changed(bob, viewer).data.trips, [])
  assert.throws(() => app.sync(alice, sharedOwner.etag), { status: 401 })
  db.exec('UPDATE users SET disabled=0 WHERE id=1')
  call(alice, 'DELETE', own + '/members/2')
  assert.deepEqual(changed(bob, viewer).data.trips, [])
})

test('自定义封面跟随协作权限和历史版本，不能借用其他行程的图片或覆盖新版本', (t) => {
  const { app, db, call, invite, token, initial } = fixture(t)
  const bytes = readFileSync(new URL('../public/photos/inari.jpg', import.meta.url))
  const cover = 'data:image/jpeg;base64,' + bytes.toString('base64')
  const uploaded = call(alice, 'PUT', own, { ...initial, cover }).trip
  assert.match(uploaded.cover, /^upload_[a-f0-9-]{36}$/)
  const show = (user) => app.readCover(user, uploaded.cover)
  assert.ok(bytes.equals(show(alice)))
  assert.throws(() => show(bob), { status: 404 })
  assert.throws(() => call(alice, 'PUT', '/api/trips/other', { ...trip, id: 'other', cover: uploaded.cover }), {
    status: 400,
  })
  assert.throws(() => call(alice, 'PUT', own, { ...initial, cover }), { status: 409 })
  assert.equal(db.prepare('SELECT count(*) n FROM trip_covers').get().n, 1)
  invite({ email: 'bob@example.com', role: 'viewer' })
  assert.throws(() => show(bob), { status: 404 })
  app.accept(bob, token())
  const memberTrip = call(bob, 'GET', shared).trip
  assert.equal(memberTrip.cover, uploaded.cover)
  assert.ok(bytes.equals(show(bob)))
  assert.throws(() => call(bob, 'PUT', shared, { ...memberTrip, cover }), { status: 403 })
  call(alice, 'PATCH', own + '/members/2', { role: 'editor' })
  const changed = call(bob, 'PUT', shared, { ...memberTrip, cover }).trip
  assert.notEqual(changed.cover, uploaded.cover)
  assert.throws(() => show(bob), { status: 404 })
  assert.throws(() => call(bob, 'PUT', shared, { ...changed, cover: uploaded.cover }), { status: 400 })
  assert.ok(bytes.equals(app.readCover(bob, changed.cover)))
  let current = call(alice, 'POST', own + '/restore', {
    version: changed.version,
    restoreVersion: uploaded.version,
  }).trip
  assert.equal(current.cover, uploaded.cover)
  assert.ok(bytes.equals(show(bob)))
  call(alice, 'DELETE', own + '/members/2')
  assert.throws(() => show(bob), { status: 404 })
  for (let i = 0; i < 10; i++) current = call(alice, 'PUT', own, { ...current, title: '行程 ' + i }).trip
  assert.equal(db.prepare('SELECT count(*) n FROM trip_covers').get().n, 1)
  assert.ok(bytes.equals(show(alice)))
  assert.ok(!JSON.stringify(app.sync(alice)).includes('base64'))
  assert.equal(db.prepare("SELECT count(*) n FROM trip_history WHERE instr(json,'base64')>0").get().n, 0)
  call(alice, 'DELETE', own)
  assert.throws(() => show(alice), { status: 404 })
  assert.equal(db.prepare('SELECT count(*) n FROM trip_covers').get().n, 0)
})
