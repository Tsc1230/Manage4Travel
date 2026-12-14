import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdmin } from '../admin.mjs'

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, admin INTEGER DEFAULT 0,
      disabled INTEGER DEFAULT 0, email TEXT, hash TEXT DEFAULT 'SECRET_HASH');
    CREATE TABLE sessions(owner INTEGER, digest TEXT, expires INTEGER);
    CREATE TABLE trips(owner INTEGER, json TEXT);
    INSERT INTO users(id,username,admin,email) VALUES
      (1,'甲',1,'SECRET_MAIL'),(2,'乙',0,NULL),(3,'丙',1,NULL),(4,'丁',0,NULL);
    INSERT INTO sessions VALUES (2,'SECRET_SESSION',9000000000000),(2,'OLD_SESSION',1);
    INSERT INTO trips VALUES (2,'SECRET_TRIP');
  `)
  return { db, ...service(db) }
}
function service(db) {
  const admin = createAdmin(db, { ApiError })
  const get = (path, id = 1) => admin.handle({ method: 'GET', path, user: { id, admin: true } })
  const post = (path, body, id = 1) =>
    admin.handle({ method: 'POST', path: '/api/admin/' + path, user: { id, admin: true }, body })
  return { ...admin, get, post, quota: (id) => get('/api/quota', id), overview: () => get('/api/admin') }
}

test('权限取自数据库，管理面板只展示汇总、调用元数据和必要的账号状态', (t) => {
  const { db, handle, get, post, audit, overview, quota } = fixture(t)
  assert.equal(handle({ method: 'GET', path: '/api/other' }), undefined)
  assert.throws(() => handle({ method: 'GET', path: '/api/quota' }), { status: 401 })
  assert.throws(() => get('/api/admin', 2), { status: 403 })
  assert.throws(() => post('members/2', { limit: 99 }, 2), { status: 403 })
  assert.throws(() => post('members/2', { admin: true }), { status: 400 })
  assert.throws(() => post('settings', { limit: 10 }, 2), { status: 403 })
  assert.throws(() => audit(1, 'SECRET_MAIL'), { status: 400 })
  audit(1, 'mail-settings')
  const data = overview()
  assert.equal(data.members.length, 4)
  assert.equal(data.members.find((m) => m.id === 2).sessions, 1)
  assert.equal(data.stats.healthy, true)
  assert.equal(data.stats.trips, 1)
  assert.equal(data.stats.tripBytes, 11)
  assert.ok(data.stats.dbBytes > 0)
  assert.equal(data.history[0].label, '修改邮件配置')
  assert.doesNotMatch(JSON.stringify(data), /SECRET/)
  assert.equal(quota(2).limit, 10)
  assert.equal(quota(1).limit, 100)
  assert.equal(data.limit, 200)
  db.exec('UPDATE users SET admin=0 WHERE id=1')
  assert.throws(() => overview(), { status: 403 })
  assert.equal(quota(1).limit, 10)
})

test('预扣在并行任务间共享，成功扣款或失败退回均只结算一次', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roam-quota-'))
  const path = join(dir, 'quota.db')
  const { db, reserve, quota, post, overview } = fixture(t, path)
  const otherDB = new DatabaseSync(path)
  t.after(() => {
    otherDB.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const second = service(otherDB)
  post('settings', { limit: 4 })
  const firstDone = reserve(2, 'guide')
  const secondDone = second.reserve(4, 'chat')
  assert.equal(quota(2).used, 3)
  assert.equal(quota(2).remaining, 7)
  assert.equal(quota(2).available, 0)
  assert.throws(() => reserve(1, 'chat'), { status: 429 })
  firstDone(false)
  firstDone(true)
  secondDone(true)
  secondDone(false)
  assert.equal(quota(2).used, 0)
  assert.equal(quota(4).used, 1)
  assert.equal(overview().used, 1)
  assert.deepEqual(
    overview().usage.map((x) => x.status),
    ['charged', 'refunded'],
  )
  const last = reserve(1, 'guide')
  assert.throws(() => second.reserve(2, 'chat'), { status: 429 })
  last(true)
  assert.equal(service(db).overview().used, 4)
})

test('个人上限支持调整、禁用 AI 和恢复默认值，保留当日用量', (t) => {
  const { db, post, reserve, quota, overview } = fixture(t)
  for (const limit of [1.5, '10', -1, NaN, Infinity, 1_000_001]) {
    assert.throws(() => post('settings', { limit }), { status: 400 })
    assert.throws(() => post('members/2', { limit }), { status: 400 })
  }
  assert.throws(() => reserve(2, 'toString'), { status: 400 })
  assert.throws(() => reserve(2, { toString: 'chat' }), { status: 400 })
  post('members/2', { limit: 3 })
  reserve(2, 'guide')(true)
  assert.throws(() => reserve(2, 'chat'), { status: 429 })
  post('members/2', { limit: 0 })
  assert.throws(() => reserve(2, 'chat'), { status: 403 })
  assert.equal(quota(2).remaining, 0)
  assert.equal(service(db).quota(2).limit, 0)
  post('members/2', { limit: null })
  assert.equal(quota(2).remaining, 7)
  post('settings', { limit: 0 })
  assert.throws(() => reserve(2, 'chat'), { status: 429 })
  assert.equal(overview().history.length, 4)
})

test('停用会撤销登录会话，不能停用或强制退出管理员', (t) => {
  const { db, reserve, post, quota } = fixture(t)
  assert.throws(() => post('members/1', { disabled: true, limit: 9 }), { status: 403 })
  assert.equal(quota(1).limit, 100)
  assert.throws(() => post('members/3', { disabled: true }), { status: 403 })
  assert.throws(() => post('members/3', { revoke: true }), { status: 403 })
  assert.throws(() => post('members/33', { disabled: true }), { status: 404 })
  post('members/2', { revoke: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0)
  db.exec("INSERT INTO sessions VALUES(2,'new',9000000000000)")
  post('members/2', { disabled: true })
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0)
  assert.throws(() => reserve(2, 'chat'), { status: 403 })
  assert.throws(() => quota(2), { status: 403 })
  post('members/2', { disabled: false })
  reserve(2, 'chat')(true)
  assert.equal(quota(2).used, 1)
  assert.equal(db.prepare('SELECT json FROM trips').get().json, 'SECRET_TRIP')
})

test('北京时间零点重置，跨日结算归入原日，进程异常后回收超时预扣', (t) => {
  const { reserve, quota, overview } = fixture(t)
  let now = Date.parse('2026-10-01T15:59:59Z')
  t.mock.method(Date, 'now', () => now)
  const work = reserve(2, 'guide')
  assert.equal(quota(2).day, '2026-10-01')
  assert.equal(quota(2).resetAt, now + 1000)
  now += 1000
  work(true)
  assert.equal(quota(2).day, '2026-10-02')
  assert.equal(quota(2).used, 0)
  assert.equal(overview().used, 0)
  reserve(2, 'chat')
  now += 11 * 60_000
  assert.equal(quota(2).used, 0)
  assert.equal(overview().usage[0].status, 'refunded')
})
