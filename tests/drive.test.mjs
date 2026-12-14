import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDrive } from '../drive.mjs'

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
const client = { clientId: 'sample-web.apps.googleusercontent.com', clientSecret: 'local-only-test' }
const env = { GOOGLE_CLIENT_ID: client.clientId, GOOGLE_CLIENT_SECRET: client.clientSecret }
const host = 'https://travel.example.org'
const scope = 'https://www.googleapis.com/auth/drive.file'

function fixture(t, extras = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mantu-drive-'))
  writeFileSync(join(dataDir, '.mail-key'), randomBytes(32))
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY,admin INTEGER,disabled INTEGER DEFAULT 0);
    INSERT INTO users(id,admin) VALUES(1,1),(2,0);
    CREATE TABLE sessions(digest TEXT PRIMARY KEY,owner INTEGER,expires INTEGER);
    INSERT INTO sessions VALUES('session',1,1800000000000),('session2',2,1800000000000);
    CREATE TABLE trips(owner INTEGER,id TEXT,json TEXT,updated INTEGER DEFAULT 0,PRIMARY KEY(owner,id));
    INSERT INTO trips(owner,id,json) VALUES(1,'city','{"title":"海边"}'),(2,'other','{"title":"PRIVATE"}');`)
  let now = 1700000000000
  const advance = (ms) => {
    now += ms
  }
  const calls = [],
    uploads = []
  const request = async (url, init) => {
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal instanceof AbortSignal)
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(init.method, 'POST')
      const params = new URLSearchParams(init.body)
      calls.push(Object.fromEntries(params))
      if (extras.exchange) return extras.exchange(params)
      return Response.json({
        access_token: 'access-test',
        scope,
        ...(params.has('code') && { refresh_token: 'refresh-test' }),
      })
    }
    assert.equal(new URL(url).origin, 'https://www.googleapis.com')
    assert.equal(init.headers.Authorization, 'Bearer access-test')
    if (init.method === 'GET') return Response.json({ files: [] })
    if (new URL(url).pathname === '/drive/v3/files')
      return Response.json({
        ...JSON.parse(init.body),
        id: 'folder',
        ownedByMe: true,
        shared: false,
        trashed: false,
      })
    uploads.push(init.body)
    extras.onUpload?.()
    return Response.json({ id: 'file' })
  }
  const initialize = () =>
    createDrive(db, { ApiError, publicUrl: host, dataDir, clock: () => now, env, request, ...extras })
  let drive = initialize()
  const restart = () => {
    drive.close()
    drive = initialize()
  }
  t.after(() => {
    drive.close()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const api = (action = '', { id = 1, sid = id === 1 ? 'session' : 'session2', body, query = '' } = {}) =>
    drive.handle({
      method: action && action !== 'callback' ? 'POST' : 'GET',
      path: '/api/drive' + (action ? '/' + action : ''),
      user: { id, admin: true },
      sid,
      body,
      url: new URL(host + '/api/drive/callback?' + query),
    })
  const start = async (id = 1) => new URL((await api('connect', { id })).url)
  const complete = (url, options = {}) =>
    api('callback', { query: 'state=' + url.searchParams.get('state') + '&code=demo-code', ...options })
  const connect = async (id = 1) => assert.deepEqual(await complete(await start(id), { id }), { ok: true })
  return { db, api, start, complete, connect, advance, uploads, calls, restart, tick: () => drive.tick() }
}

test('只有管理员可保存 OAuth 配置，密钥和用户授权密文不出现在状态响应，重启仍能备份', async (t) => {
  const { api, db, restart, connect, tick, uploads } = fixture(t, { env: {} })
  assert.equal((await api()).configured, false)
  await assert.rejects(api('connect'), { status: 409 })
  await assert.rejects(api('config', { id: 2, body: client }), { status: 403 })
  await assert.rejects(api('config', { body: { ...client, clientId: 'invalid' } }), { status: 400 })
  const status = await api('config', { body: client })
  assert.equal(status.redirectUrl, host + '/api/drive/callback')
  assert.equal(status.configured, true)
  assert.doesNotMatch(JSON.stringify(status), /local-only-test|clientSecret|clientId|sample-web/)
  await connect()
  await assert.rejects(api('config', { body: { ...client, clientId: 'other.apps.googleusercontent.com' } }), {
    status: 409,
  })
  const sealed = Buffer.from(db.prepare('SELECT sealed FROM drive_client').get().sealed)
  assert.ok(!sealed.includes(client.clientSecret))
  const refresh = Buffer.from(db.prepare('SELECT secret FROM drive_links').get().secret)
  assert.ok(!refresh.includes('refresh-test'))
  restart()
  assert.equal((await api()).pending, true)
  await tick()
  assert.equal(uploads.length, 1)
  assert.match(uploads[0], /海边/)
  assert.doesNotMatch(uploads[0], /PRIVATE/)
  const after = await api()
  assert.equal(after.folderUrl, 'https://drive.google.com/drive/folders/folder')
  assert.equal(after.pending, false)
  assert.equal(after.lastSuccess, 1700000000000)
  assert.doesNotMatch(JSON.stringify(after), /local-only-test|refresh-test|access-test/)
  assert.equal((await api('', { id: 2 })).connected, false)
})

test('OAuth 仅请求 drive.file，校验 PKCE、会话、单次 state、有效期及拒绝授权', async (t) => {
  const { api, start, complete, calls, advance } = fixture(t)
  await assert.rejects(api('config', { body: client }), { status: 409 })
  const url = await start()
  assert.equal(url.origin, 'https://accounts.google.com')
  assert.equal(url.searchParams.get('scope'), scope)
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(!url.href.includes(client.clientSecret))
  assert.equal((await complete(url, { sid: 'another' })).ok, false)
  assert.equal((await complete(url, { id: 2 })).ok, false)
  assert.equal(calls.length, 0)
  assert.equal((await complete(url)).ok, true)
  const exchange = calls[0]
  assert.equal(exchange.grant_type, 'authorization_code')
  assert.equal(exchange.redirect_uri, host + '/api/drive/callback')
  assert.equal(
    createHash('sha256').update(exchange.code_verifier).digest('base64url'),
    url.searchParams.get('code_challenge'),
  )
  assert.equal((await complete(url)).ok, false)
  const cancelled = await start()
  assert.equal(
    (
      await complete(cancelled, {
        query: 'state=' + cancelled.searchParams.get('state') + '&error=access_denied',
      })
    ).ok,
    false,
  )
  assert.equal((await complete(cancelled)).ok, false)
  const expired = await start()
  advance(11 * 60_000)
  assert.equal((await complete(expired)).ok, false)
  assert.equal(calls.length, 1)
})

test('PUBLIC_URL 无效时禁用 Drive，回调地址不泄露凭据、路径或查询参数', async (t) => {
  for (const publicUrl of ['bad URL', 'http://travel.example.org', 'https://user:test-pass@trip.example']) {
    const { api, tick, calls } = fixture(t, { publicUrl })
    const state = await api()
    assert.equal(state.configured, false)
    assert.equal(state.redirectUrl, '')
    assert.match(state.error, /PUBLIC_URL/)
    assert.doesNotMatch(JSON.stringify(state), /test-pass|bad URL/)
    await assert.rejects(api('connect'), { status: 409 })
    await assert.rejects(api('backup'), { status: 409 })
    await tick()
    assert.equal(calls.length, 0)
  }
  for (const base of [host, 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    const { api, start } = fixture(t, { publicUrl: base + '/path?q=private#test' })
    const callback = base + '/api/drive/callback'
    assert.equal((await api()).redirectUrl, callback)
    assert.equal((await start()).searchParams.get('redirect_uri'), callback)
  }
})

test('等待 Google 返回时会话被撤销、到期或账号被停用，均不能绑定', async (t) => {
  for (const change of [
    "DELETE FROM sessions WHERE digest='session'",
    "UPDATE sessions SET expires=1700000000000 WHERE digest='session'",
    "UPDATE sessions SET owner=2 WHERE digest='session'",
    'UPDATE users SET disabled=1 WHERE id=1',
  ]) {
    const response = Promise.withResolvers()
    const { db, start, complete, calls } = fixture(t, { exchange: () => response.promise })
    const pending = complete(await start())
    assert.equal(calls.length, 1)
    db.exec(change)
    response.resolve(Response.json({ access_token: 'access', refresh_token: 'refresh', scope }))
    assert.deepEqual(await pending, { ok: false })
    assert.equal(db.prepare('SELECT count(*) AS n FROM drive_links').get().n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM drive_oauth').get().n, 0)
  }
})

test('备份期间账号被禁用或授权发生变化时停止后续行程上传', async (t) => {
  for (const change of [
    'UPDATE users SET disabled=1 WHERE id=1',
    "UPDATE drive_links SET binding='replacement' WHERE owner=1",
  ]) {
    const { db, connect, uploads, tick } = fixture(t, {
      onUpload: () => {
        if (uploads.length === 1) db.exec(change)
      },
    })
    db.exec(`INSERT INTO trips(owner,id,json) VALUES(1,'zoo','{"title":"动物园"}')`)
    await connect()
    await tick()
    assert.equal(uploads.length, 1)
    assert.match(uploads[0], /海边/)
    const row = db.prepare('SELECT * FROM drive_links WHERE owner=1').get()
    assert.equal(row.last_success, null)
    assert.equal(row.attempts, 0)
    assert.equal(row.synced, 0)
  }
})

test('新编辑触发备份，不传他人行程，无变化时不访问 Google，失败退避，手动可触发重试', async (t) => {
  let attempts = 0
  const { db, connect, api, tick, calls, advance } = fixture(t, {
    upload: async () => {
      attempts++
      if (attempts === 1) throw new Error('secret provider response')
      if (attempts === 2) db.exec("UPDATE trips SET json='{}' WHERE owner=1")
      return { folderId: 'folder1', uploaded: 1 }
    },
  })
  await connect()
  await tick()
  const failed = await api()
  assert.equal(failed.pending, true)
  assert.match(failed.error, /重试/)
  assert.doesNotMatch(failed.error, /secret/)
  await tick()
  assert.equal(attempts, 1)
  advance(60000)
  await Promise.all([tick(), tick()])
  assert.equal(attempts, 2)
  assert.equal((await api()).pending, true)
  await tick()
  assert.equal((await api()).pending, false)
  db.exec("UPDATE trips SET json='{}' WHERE owner=2")
  await tick()
  assert.equal(attempts, 3)
  assert.equal(calls.length, 4)
  assert.equal((await api('backup')).pending, true)
  await tick()
  assert.equal(attempts, 4)
  db.exec("INSERT INTO trips(owner,id,json) VALUES (1,'new','{}')")
  await tick()
  assert.equal(attempts, 5)
  db.exec("DELETE FROM trips WHERE owner=1 AND id='new'")
  await tick()
  assert.equal(attempts, 6)
})

test('断开同步中止正在运行的备份，迟到的回调和任务都不会恢复授权', async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const { api, connect, start, complete, tick, calls } = fixture(t, {
    upload: async (_, options) => {
      entered.resolve(options.signal)
      await release.promise
      return { folderId: 'folder1', uploaded: 1 }
    },
  })
  await connect()
  const next = await start()
  const pending = tick()
  const signal = await entered.promise
  assert.equal(signal.aborted, false)
  assert.equal((await api('disconnect')).connected, false)
  assert.equal(signal.aborted, true)
  assert.equal((await complete(next)).ok, false)
  release.resolve()
  await pending
  await tick()
  assert.equal(calls.length, 2)
  assert.equal((await api()).lastSuccess, null)
  await assert.rejects(api('backup'), { status: 409 })
})

test('刷新令牌失效时要求重新授权，停用账号不再上传', async (t) => {
  const { db, api, connect, tick, calls } = fixture(t, {
    exchange: (params) =>
      params.has('code')
        ? Response.json({ access_token: 'access', refresh_token: 'refresh', scope })
        : Response.json({ error: 'invalid_grant', error_description: 'no echo' }, { status: 400 }),
  })
  await connect()
  db.exec('UPDATE users SET disabled=1 WHERE id=1')
  await tick()
  assert.equal(calls.length, 1)
  db.exec('UPDATE users SET disabled=0 WHERE id=1')
  await tick()
  const status = await api()
  assert.equal(status.connected, false)
  assert.equal(status.pending, false)
  assert.match(status.error, /重新连接/)
  assert.doesNotMatch(status.error, /no echo/)
  assert.equal(db.prepare('SELECT secret FROM drive_links WHERE owner=1').get().secret, null)
  await tick()
  assert.equal(calls.length, 2)
})
