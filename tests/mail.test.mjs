import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMail } from '../mail.mjs'

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const minute = 60_000
const config = { provider: '163', email: 'sender@example.test', pass: 'PRIVATE_SMTP_TOKEN', bindToSelf: true }
const trip = {
  title: '春游',
  start: '2027-04-03',
  checklist: [{ text: 'PRIVATE_TODO', done: false }],
  days: [
    { stops: [{ name: '清水寺', start: '08:30', note: 'PRIVATE_NOTE' }] },
    { stops: [{ name: '岚山', start: '09:30' }] },
  ],
}
const reminder = { tripId: 'kyoto', time: '08:30', zone: 'Asia/Tokyo', before: 1, daily: true }
const shared = { ...reminder, tripId: 'shared_1_kyoto' }
const email = 'traveller@example.test'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  const dataDir = mkdtempSync(join(tmpdir(), 'roam-mail-'))
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY, admin INTEGER, disabled INTEGER DEFAULT 0, email TEXT UNIQUE);
    CREATE TABLE trips(owner INTEGER,id TEXT,json TEXT,PRIMARY KEY(owner,id));
    CREATE TABLE trip_members(owner INTEGER,trip_id TEXT,member INTEGER);
    CREATE TABLE trip_invites(id INTEGER PRIMARY KEY,owner INTEGER,trip_id TEXT,expires INTEGER,email TEXT);
    INSERT INTO users(id,admin,email) VALUES (1,1,NULL),(2,0,'member@example.test'),(3,0,NULL);
    INSERT INTO trip_members VALUES(1,'kyoto',2);
  `)
  db.prepare("INSERT INTO trips VALUES (1,'kyoto',?)").run(JSON.stringify(trip))
  let now = Date.parse('2027-04-01T23:29:00Z')
  const sent = [],
    attempts = [],
    verified = [],
    audits = [],
    errors = []
  const options = {
    ApiError,
    dataDir,
    publicUrl: 'https://roam.example.test',
    clock: () => now,
    audit: (...args) => audits.push(args),
    transport: (account) => ({
      async verify() {
        verified.push(account)
        return true
      },
      async sendMail(message) {
        attempts.push(message)
        if (errors.length) throw errors.shift()
        sent.push(message)
        return { rejected: [] }
      },
    }),
  }
  const mail = createMail(db, options)
  const call = (id, path, body) =>
    mail.handle({
      method: body ? 'POST' : 'GET',
      path: '/api/' + path,
      body,
      user: db.prepare('SELECT * FROM users WHERE id=?').get(id),
    })
  const enable = () => call(1, 'admin/mail', config)
  const request = () => call(3, 'email/request', { email })
  const jobs = () => db.prepare('SELECT * FROM mail_jobs ORDER BY id').all()
  const advance = (ms) => {
    now += ms
  }
  const at = (iso) => {
    now = Date.parse(iso)
  }
  return {
    db,
    dataDir,
    mail,
    options,
    sent,
    attempts,
    verified,
    audits,
    errors,
    call,
    enable,
    request,
    jobs,
    advance,
    at,
  }
}

test('发信配置和测试仅限管理员，授权码加密，测试收件人只能是发信邮箱', async (t) => {
  const { db, dataDir, mail, options, sent, verified, audits, call, enable, request } = fixture(t)
  assert.equal(mail.mailReady(), false)
  await assert.rejects(request(), { status: 503 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM verify_email').get().n, 0)
  await assert.rejects(call(2, 'admin/mail', config), { status: 403 })
  await assert.rejects(call(2, 'admin/mail'), { status: 403 })
  await assert.rejects(call(2, 'admin/mail/test', {}), { status: 403 })
  await assert.rejects(call(1, 'admin/mail', { ...config, provider: 'unknown' }), { status: 400 })
  assert.equal(verified.length, 0)
  await enable()
  assert.equal(verified.length, 1)
  assert.equal(sent.length, 0)
  assert.equal(mail.mailReady(), true)
  assert.equal(createMail(db, options).mailReady(), true)
  assert.equal(statSync(join(dataDir, '.mail-key')).mode & 0o077, 0)
  assert.doesNotMatch(
    db.prepare('SELECT config FROM mail_sender').get().config,
    /PRIVATE_SMTP_TOKEN|sender@example/,
  )
  assert.equal(db.prepare('SELECT email FROM users WHERE id=1').get().email, config.email)
  await call(1, 'admin/mail/test', { to: 'other@example.test' })
  await assert.rejects(call(1, 'admin/mail/test', {}), { status: 400 })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to.address, config.email)
  assert.deepEqual(audits, [
    [1, 'mail-settings'],
    [1, 'mail-test'],
  ])
  const view = await call(1, 'admin/mail')
  assert.equal(view.jobs[0].status, 'sent')
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_SMTP_TOKEN/)
  await request()
  await call(1, 'admin/mail/disable', {})
  await mail.deliver()
  assert.equal(sent.length, 1)
  assert.equal(mail.mailReady(), false)
  assert.equal((await call(1, 'admin/mail')).jobs[0].status, 'cancelled')
})

test('验证码只进收件箱，接口不回显，任务密文在完成后销毁，验证码限时且只能用一次', async (t) => {
  const { db, mail, enable, request, jobs, sent, call } = fixture(t)
  await enable()
  assert.deepEqual(await request(), { ok: true })
  await assert.rejects(request(), { status: 429 })
  const pending = jobs()[0]
  assert.equal(pending.status, 'queued')
  assert.equal(pending.recipient, 't***@example.test')
  assert.ok(pending.content)
  assert.doesNotMatch(pending.content, /验证码|traveller@example/)
  assert.equal(db.prepare('SELECT digest FROM verify_email').get().digest.byteLength, 32)
  assert.equal((await call(2, 'reminders')).jobs.length, 0)
  await Promise.all([mail.deliver(), mail.deliver()])
  assert.equal(sent.length, 1)
  const code = sent[0].text.match(/\b\d{6}\b/)?.[0]
  assert.ok(code)
  assert.equal(sent[0].to.address, email)
  assert.equal(jobs()[0].content, null)
  for (const view of [await call(3, 'reminders'), await call(1, 'admin/mail')]) {
    const [job] = view.jobs
    assert.equal(job.status, 'sent')
    assert.equal(job.code, null)
    assert.equal(job.recipient, pending.recipient)
    assert.doesNotMatch(JSON.stringify(view), /traveller@example|验证码|"content"|"digest"/)
    assert.ok(!Object.values(job).includes(code))
  }
  const verify = (fields) => call(3, 'email/verify', { email, code, ...fields })
  await assert.rejects(verify({ email: 'wrong@example.test' }), { status: 400 })
  await assert.rejects(call(2, 'email/verify', { email, code }), { status: 400 })
  assert.deepEqual(await verify(), { ok: true })
  assert.equal((await call(3, 'reminders')).email, email)
  await assert.rejects(verify(), { status: 400 })
})

test('重复请求会撤销旧验证码邮件，输错五次锁定，过期后不可绑定', async (t) => {
  const { mail, request, enable, jobs, advance, sent, call } = fixture(t)
  await enable()
  await request()
  advance(minute + 1)
  await request()
  await mail.deliver()
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['cancelled', 'sent'],
  )
  const verify = (code) => call(3, 'email/verify', { email, code })
  for (let i = 0; i < 5; i++) await assert.rejects(verify('000000'), { status: 400 })
  await assert.rejects(verify(sent[0].text.match(/\b\d{6}\b/)[0]), /失效/)
  advance(minute + 1)
  await request()
  await mail.deliver()
  advance(11 * minute)
  await assert.rejects(verify(sent[1].text.match(/\b\d{6}\b/)[0]), /失效/)
  assert.equal((await call(3, 'reminders')).email, null)
})

test('投递邀请前重新检查撤销、过期与邮箱匹配，后台不暴露邀请链接', async (t) => {
  const { db, mail, enable, options, sent, jobs, call } = fixture(t)
  await enable()
  for (const id of [1, 2, 3, 4]) {
    db.prepare("INSERT INTO trip_invites VALUES(?,1,'kyoto',?,?)").run(id, options.clock() + minute, email)
    mail.enqueue({
      actor: 1,
      to: email,
      kind: 'invite',
      inviteId: id,
      subject: '旅行邀请',
      text: 'PRIVATE_LINK_' + id,
    })
  }
  db.exec(`DELETE FROM trip_invites WHERE id=1;
    UPDATE trip_invites SET expires=0 WHERE id=2;
    UPDATE trip_invites SET email='different@example.test' WHERE id=3`)
  await mail.deliver()
  assert.deepEqual(
    sent.map((m) => m.text),
    ['PRIVATE_LINK_4'],
  )
  assert.deepEqual(
    jobs().map((j) => j.status),
    ['cancelled', 'cancelled', 'cancelled', 'sent'],
  )
  assert.ok(jobs().every((j) => j.content === null))
  assert.doesNotMatch(JSON.stringify(await call(1, 'admin/mail')), /PRIVATE_LINK|traveller@example/)
})

test('按订阅者所在时区投递行前提醒和当日行程，同日反复调度不重复', async (t) => {
  const { db, mail, options, enable, sent, call, advance, at } = fixture(t)
  await enable()
  await assert.rejects(call(1, 'reminders', { ...reminder, zone: 'bad/zone' }), { status: 400 })
  await assert.rejects(call(3, 'reminders', shared), { status: 403 })
  await call(1, 'reminders', reminder)
  await call(2, 'reminders', { ...shared, zone: 'America/Los_Angeles' })
  mail.schedule()
  await mail.deliver()
  assert.equal(sent.length, 0)
  advance(minute) // April 2 08:30 in Tokyo, still April 1 in LA
  mail.schedule()
  mail.schedule()
  const restarted = createMail(db, options)
  restarted.schedule()
  await Promise.all([mail.deliver(), restarted.deliver()])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to.address, config.email)
  assert.match(sent[0].subject, /1 天出发/)
  assert.match(sent[0].text, /清水寺/)
  assert.doesNotMatch(sent[0].text, /PRIVATE_NOTE|PRIVATE_TODO/)
  at('2027-04-02T15:30:00Z') // April 2 08:30 in LA (daylight time)
  mail.schedule()
  await mail.deliver()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].to.address, 'member@example.test')
  assert.match(sent[1].text, /#trip=shared_1_kyoto/)
  for (const date of ['02', '03', '04']) {
    at('2027-04-' + date + 'T23:30:00Z')
    mail.schedule()
    await mail.deliver()
    mail.schedule()
    await mail.deliver()
  }
  assert.equal(sent.length, 4)
  assert.match(sent[2].subject, /第 1 天/)
  assert.match(sent[2].text, /清水寺/)
  assert.match(sent[3].text, /岚山/)
  assert.doesNotMatch(sent[3].text, /清水寺/)
})

test('排队后取消提醒或移出协作成员，都不再发送行程', async (t) => {
  const { db, mail, enable, call, advance, jobs, sent } = fixture(t)
  await enable()
  await call(1, 'reminders', reminder)
  await call(2, 'reminders', shared)
  advance(minute)
  mail.schedule()
  assert.equal(jobs().length, 2)
  await call(1, 'reminders', { tripId: 'kyoto', daily: false, before: 0 })
  db.exec('DELETE FROM trip_members WHERE member=2')
  await mail.deliver()
  assert.equal(sent.length, 0)
  assert.ok(jobs().every((j) => j.status === 'cancelled' && j.content === null))
  advance(1440 * minute)
  mail.schedule()
  assert.equal(jobs().length, 2)
  assert.deepEqual((await call(2, 'reminders')).items, [])
  await assert.rejects(call(2, 'reminders', shared), { status: 403 })
})

test('临时故障按 1 分钟、4 分钟退避后重试，成功后不再投递，认证错误立即停止', async (t) => {
  const { mail, enable, request, errors, attempts, jobs, sent, advance } = fixture(t)
  await enable()
  await request()
  errors.push(new Error('PRIVATE_SMTP_TOKEN'), new Error('PRIVATE_SMTP_TOKEN'))
  await mail.deliver()
  await mail.deliver()
  assert.equal(attempts.length, 1)
  assert.equal(jobs()[0].status, 'queued')
  assert.doesNotMatch(jobs()[0].code, /PRIVATE_SMTP_TOKEN/)
  advance(minute)
  await mail.deliver()
  advance(4 * minute - 1)
  await mail.deliver()
  assert.equal(attempts.length, 2)
  advance(1)
  await mail.deliver()
  await mail.deliver()
  assert.equal(sent.length, 1)
  assert.equal(jobs()[0].attempts, 3)
  assert.equal(jobs()[0].content, null)
  await request()
  errors.push(Object.assign(new Error('private error'), { code: 'EAUTH' }))
  await mail.deliver()
  advance(5 * minute)
  await mail.deliver()
  assert.equal(attempts.length, 4)
  assert.equal(jobs()[1].status, 'failed')
  assert.equal(jobs()[1].content, null)
})

test('发送中断且结果未知的邮件不会自动重复发送', async (t) => {
  const { db, mail, request, enable, advance, attempts, jobs } = fixture(t)
  await enable()
  await request()
  db.exec("UPDATE mail_jobs SET status='sending',attempts=1")
  advance(6 * minute)
  await mail.deliver()
  assert.equal(attempts.length, 0)
  assert.equal(jobs()[0].status, 'failed')
  assert.equal(jobs()[0].content, null)
})

test('单条行程数据损坏时，其他成员仍会按时收到提醒和验证码', async (t) => {
  const { db, mail, enable, call, request, advance, sent, jobs } = fixture(t)
  const logs = t.mock.method(console, 'error', () => {})
  await enable()
  const insert = db.prepare('INSERT INTO trips VALUES(1,?,?)')
  const broken = [
    '{',
    JSON.stringify({ ...trip, checklist: {} }),
    JSON.stringify({ ...trip, days: [{ stops: [null] }] }),
  ]
  for (const [index, json] of broken.entries()) {
    const tripId = 'legacy-' + index
    insert.run(tripId, json)
    await call(1, 'reminders', { ...reminder, tripId })
  }
  await call(2, 'reminders', shared)
  await request()
  advance(minute)
  mail.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent.map((m) => m.to.address).sort(), ['member@example.test', email])
  assert.ok(jobs().every((j) => j.status === 'sent'))
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map((c) => c.arguments)), /PRIVATE_|traveller@example/)
})

test('提醒调度遇到数据库错误时，已排队的验证码仍能发出', async (t) => {
  const { db, mail, enable, request, sent } = fixture(t)
  const logs = t.mock.method(console, 'error', () => {})
  await enable()
  await request()
  db.exec('ALTER TABLE reminders RENAME TO unavailable_reminders')
  mail.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(logs.mock.callCount(), 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to.address, email)
})
