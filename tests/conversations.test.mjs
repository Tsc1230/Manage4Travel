import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createConversations } from '../conversations.mjs'
import { createSharing } from '../sharing.mjs'

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
const owner = { id: 1 }
const guest = { id: 2 }
const trip = {
  id: 'city',
  title: '京都',
  cover: 'spring',
  start: '2026-10-09',
  destination: { name: '京都', lat: 35, lng: 135, address: '日本' },
  checklist: [],
  days: [{ stops: [] }],
}
const proposal = {
  reply: '建议参观清水寺[1]',
  changes: [{ op: 'add', day: 1, name: '清水寺', lat: 35, lng: 135 }],
  sources: [{ url: 'https://visit.example.org/temple', title: '景点官网' }],
  activity: ['查询网页'],
  notice: '请核对时间',
}
function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,name_key TEXT UNIQUE,email TEXT UNIQUE,disabled INTEGER DEFAULT 0);
    INSERT INTO users(id,username,name_key) VALUES(1,'Alice','alice'),(2,'Bob','bob');
    CREATE TABLE trips(owner INTEGER REFERENCES users(id) ON DELETE CASCADE,id TEXT,updated INTEGER,json TEXT,PRIMARY KEY(owner,id));`)
  const sharing = createSharing(db, { ApiError })
  const reopen = () => createConversations(db, { ApiError, sharing })
  let chat = reopen()
  const call = (user, method, tail = '', body = {}, tripId = trip.id) => {
    const url = new URL('https://example.org/api/conversations' + (tail ? '/' + tail : ''))
    url.searchParams.set('trip', tripId)
    return chat.handle({ user, method, path: url.pathname, url, body })
  }
  const save = (user, method, path, body) => sharing.handle({ user, method, path: '/api/trips/' + path, body })
  save(owner, 'PUT', trip.id, trip)
  const create = (user = owner, tripId = trip.id) => call(user, 'POST', '', { tripId }).conversation
  const begin = (user, c, extra = {}) =>
    chat.begin(user, {
      conversationId: c.id,
      conversationVersion: c.version,
      message: '整理行程',
      trip: { id: c.tripId, version: 1 },
      ...extra,
    })
  return {
    db,
    call,
    create,
    begin,
    save,
    finish: chat.finish,
    reload: () => {
      chat = reopen()
    },
  }
}

test('私有多对话按最近活动排列，重开保留图文提案和来源，不保存原图、请求历史或额外字段', (t) => {
  const { db, call, create, begin, finish, reload } = setup(t)
  const first = create(),
    second = create(),
    sample = create(owner, 'kyoto-sample')
  assert.deepEqual(
    call(owner, 'GET').conversations.map((c) => c.id),
    [second.id, first.id],
  )
  assert.equal(call(owner, 'GET', '', {}, 'kyoto-sample').conversations[0].id, sample.id)
  assert.equal(first.version, 0)
  const turn = begin(owner, first, {
    images: ['data:image/jpeg;base64,PRIVATE'],
    imageMode: 'memory',
    message: '',
    history: [{ content: 'PRIVATE' }],
  })
  assert.deepEqual(turn.history, [])
  const latest = finish(owner, turn, { ...proposal, trace: 'PRIVATE' })
  assert.equal(latest.version, 1)
  assert.match(latest.title, /补记旅行/)
  reload()
  const listed = call(owner, 'GET').conversations
  assert.equal(listed[0].id, latest.id)
  const { messages } = call(owner, 'GET', first.id)
  assert.deepEqual(messages, [
    { role: 'user', content: '[补记旅行 · 1 张图片]' },
    {
      role: 'assistant',
      content: proposal.reply,
      tripVersion: 1,
      imageMode: 'memory',
      activity: proposal.activity,
      notice: proposal.notice,
      sources: proposal.sources,
      changes: proposal.changes,
    },
  ])
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM conversation_turns').all()), /PRIVATE|base64/)
  const renamed = call(owner, 'PATCH', first.id, { title: '春游' }).conversation
  assert.equal(renamed.version, 2)
  assert.equal(renamed.title, '春游')
  assert.throws(() => call(owner, 'PATCH', first.id, { title: '  ' }), { status: 400 })
  assert.throws(() => call(owner, 'PATCH', first.id, { status: 'applied', version: 1 }), { status: 409 })
  const applied = call(owner, 'PATCH', first.id, { status: 'applied', version: 2 }).conversation
  assert.equal(applied.version, 3)
  assert.equal(call(owner, 'GET', first.id).messages.at(-1).status, 'applied')
  assert.throws(() => call(owner, 'PATCH', first.id, { status: 'dismissed', version: 3 }), { status: 409 })
  call(owner, 'PATCH', first.id, { status: 'undone', version: 3 })
  assert.equal(call(owner, 'GET', first.id).messages.at(-1).status, 'undone')
  assert.deepEqual(call(owner, 'DELETE', first.id), { ok: true })
  assert.throws(() => call(owner, 'GET', first.id), { status: 404 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_turns').get().n, 0)
})

test('消息成对提交，冲突、失败和删除不会留下一半记录，下一轮仅发送最近十条文字', (t) => {
  const { db, call, create, begin, finish } = setup(t)
  let c = create()
  const stale = begin(owner, c)
  assert.throws(() => finish(owner, stale, { reply: '' }), { status: 502 })
  db.exec(
    "CREATE TRIGGER reject_update BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT,'conflict'); END;",
  )
  assert.throws(() => finish(owner, stale, proposal), /conflict/)
  assert.deepEqual(call(owner, 'GET', c.id).messages, [])
  db.exec('DROP TRIGGER reject_update')
  for (let i = 0; i < 7; i++) {
    const turn = begin(owner, c, { message: '问题 ' + i })
    c = finish(owner, turn, { ...proposal, reply: '回复 ' + i })
  }
  assert.equal(c.version, 7)
  assert.throws(() => finish(owner, stale, proposal), { status: 409 })
  const next = begin(owner, c)
  assert.equal(next.history.length, 10)
  assert.deepEqual(next.history[0], { role: 'user', content: '问题 2' })
  assert.deepEqual(next.history.at(-1), { role: 'assistant', content: '回复 6' })
  assert.equal(call(owner, 'GET', c.id).messages.length, 14)
  call(owner, 'DELETE', c.id)
  assert.throws(() => finish(owner, next, proposal), { status: 404 })
})

test('成员只能访问自己的对话，收回成员或删除行程清理关联，期间返回的回复不会恢复已删除会话', (t) => {
  const { db, call, create, begin, finish, save } = setup(t)
  const own = create()
  assert.throws(() => create(guest, 'shared_1_city'), { status: 404 })
  assert.throws(() => begin(owner, own, { trip: { id: 'kyoto-sample' } }), { status: 400 })
  const add = () => db.exec("INSERT INTO trip_members(owner,trip_id,member,role) VALUES(1,'city',2,'editor')")
  add()
  const other = create(guest, 'shared_1_city')
  for (const method of ['GET', 'PATCH', 'DELETE'])
    assert.throws(() => call(guest, method, own.id), { status: 404 })
  assert.throws(() => begin(owner, other), { status: 404 })
  finish(owner, begin(owner, own), proposal)
  const saved = finish(guest, begin(guest, other), proposal)
  const pending = begin(guest, saved)
  save(owner, 'DELETE', 'city/members/2')
  add()
  assert.throws(() => finish(guest, pending, proposal), { status: 404 })
  assert.deepEqual(call(guest, 'GET', '', {}, 'shared_1_city').conversations, [])
  create(guest, 'shared_1_city')
  save(owner, 'DELETE', 'city')
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_turns').get().n, 0)
})

test('示例旅行同样要求有效登录，隐藏带凭证链接，禁止任意改写历史', (t) => {
  const { db, call, create, begin, finish } = setup(t)
  const c = create(owner, 'kyoto-sample')
  const turn = begin(owner, c, { message: '查看 https://example.org/plan?token=PRIVATE 这个地址' })
  const saved = finish(owner, turn, { reply: '没有公开网址' })
  const result = call(owner, 'GET', c.id)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  assert.throws(() => call(owner, 'PATCH', c.id, { messages: [] }), { status: 400 })
  assert.throws(() => call(owner, 'PATCH', c.id, { status: 'applied', version: saved.version }), {
    status: 409,
  })
  db.exec('UPDATE users SET disabled=1 WHERE id=1')
  assert.throws(() => begin(owner, saved), { status: 401 })
  assert.throws(() => create(owner, 'kyoto-sample'), { status: 401 })
})

test('分享链接归档与模型读取独立，省略的历史来源不会令其他引用错位', (t) => {
  const { call, create, begin, finish } = setup(t)
  const thread = create()
  const product = 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=12345678901'
  const message = product + '&__password=NOT_STORED&_projVer=2.5.5第3天行程'
  const page = { title: '观光指南', url: 'https://example.org/visit' }
  finish(owner, begin(owner, thread, { message }), {
    reply: '第一项[1]。第二项[2]。',
    sources: [{ title: '临时分享', url: 'https://example.org/plan?token=NOT_STORED' }, page],
  })
  const saved = call(owner, 'GET', thread.id)
  assert.doesNotMatch(JSON.stringify(saved), /NOT_STORED|__password|_projVer/)
  assert.equal(saved.messages[0].content, product + '第3天行程')
  assert.equal(saved.messages[1].sources[0].url, '')
  assert.deepEqual(saved.messages[1].sources[1], page)
})

test('已提交新消息后旧版本不能误改最新提案，保留完整的 12 个引用', (t) => {
  const { call, create, begin, finish } = setup(t)
  const c = create()
  const sources = Array.from({ length: 12 }, (_, i) => ({
    url: 'https://example.org/' + i,
    title: '公开来源 ' + i,
  }))
  const first = finish(owner, begin(owner, c), { ...proposal, sources })
  const second = finish(owner, begin(owner, first), proposal)
  assert.throws(() => call(owner, 'PATCH', c.id, { status: 'applied', version: first.version }), {
    status: 409,
  })
  const messages = call(owner, 'GET', c.id).messages
  assert.deepEqual(messages[1].sources, sources)
  assert.equal(messages.at(-1).status, undefined)
  call(owner, 'PATCH', c.id, { status: 'dismissed', version: second.version })
  assert.equal(call(owner, 'GET', c.id).messages.at(-1).status, 'dismissed')
})
