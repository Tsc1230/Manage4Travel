import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { exportTrip, portableTrip, uploadBackups } from '../drive-upload.mjs'

const place = { name: '京都', address: '日本', lat: 35.01, lng: 135.76 }
const original = {
  title: '京都 / 漫游',
  start: '2027-04-01',
  destination: { ...place, private: 'PRIVATE' },
  cover: 'spring',
  role: 'owner',
  editedBy: 'PRIVATE',
  inviteToken: 'PRIVATE',
  conversation: { text: 'PRIVATE' },
  days: [
    {
      stops: [
        {
          ...place,
          id: 'stop',
          name: '清水寺',
          mode: 'walk',
          start: '09:00',
          end: '',
          note: '早到 https://example.org/#invite=PRIVATE',
          secret: 'PRIVATE',
          guide: {
            text: '建议步行',
            createdAt: 123,
            sources: [
              { title: '来源', url: 'https://example.org/visit?utm_source=PRIVATE', apiKey: 'PRIVATE' },
              { title: 'PRIVATE', url: 'https://example.org?token=PRIVATE' },
              { title: 'PRIVATE', url: 'javascript:PRIVATE' },
            ],
            noteLinks: [{ title: '笔记', url: 'https://example.org/note' }],
            xiaohongshuUrl: 'https://www.xiaohongshu.com/search_result?keyword=kyoto',
          },
        },
      ],
    },
  ],
  checklist: [{ id: 'item', text: '带相机', done: true, checkedBy: 'PRIVATE' }],
}
function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE trips (owner INTEGER, id TEXT, updated INTEGER, json TEXT, PRIMARY KEY(owner,id));
 CREATE TABLE trip_covers(owner INTEGER, trip_id TEXT, token TEXT, last_version INTEGER, jpeg BLOB);`)
  const put = (owner, id, patch = {}) =>
    db
      .prepare('INSERT OR REPLACE INTO trips VALUES (?,?,?,?)')
      .run(owner, id, 555, JSON.stringify({ ...original, id, ...patch }))
  put(1, 'k')
  put(2, 'k', { title: 'PRIVATE' })
  put(2, 'other', { title: 'PRIVATE' })
  return { db, put }
}

function mockDrive(db) {
  const accessToken = randomUUID(),
    folders = [],
    files = [],
    uploads = []
  let missingOnPatch = false,
    nextId = 0
  const created = (fields) => ({
    id: 'id_' + ++nextId,
    shared: false,
    ownedByMe: true,
    trashed: false,
    ...fields,
  })
  const request = async (target, { signal, method, redirect, headers, body }) => {
    const url = new URL(target)
    assert.equal(url.origin, 'https://www.googleapis.com')
    assert.equal(redirect, 'error')
    assert.ok(signal instanceof AbortSignal)
    assert.equal(headers.Authorization, 'Bearer ' + accessToken)
    assert.ok(!target.includes(accessToken))
    if (method === 'GET') {
      assert.equal(url.pathname, '/drive/v3/files')
      const q = url.searchParams.get('q')
      assert.match(q, /trashed = false/)
      assert.match(q, /appProperties/)
      const listing = q.includes('in parents') ? files : folders
      // First page can be empty even when more data is available.
      return Response.json(
        url.searchParams.has('pageToken') ? { files: listing } : { files: [], nextPageToken: 'next' },
      )
    }
    assert.doesNotMatch(body, /PRIVATE/)
    assert.ok(!body.includes(accessToken))
    if (url.pathname === '/drive/v3/files') {
      assert.equal(method, 'POST')
      const folder = created(JSON.parse(body))
      assert.equal(folder.name, '漫途 · 旅行备份')
      assert.equal(folder.mimeType, 'application/vnd.google-apps.folder')
      assert.equal(folder.parents, undefined)
      folders.push(folder)
      return Response.json(folder)
    }
    assert.match(url.pathname, /^\/upload\/drive\/v3\/files(?:\/id_\d+)?$/)
    assert.equal(url.searchParams.get('uploadType'), 'multipart')
    const boundary = headers['Content-Type'].match(/^multipart\/related; boundary=(.+)$/)[1]
    const parts = body.split('--' + boundary)
    assert.equal(parts.length, 4)
    assert.equal(parts[3], '--\r\n')
    const part = (n) => parts[n].split('\r\n\r\n')[1].slice(0, -2)
    const metadata = JSON.parse(part(1))
    const bytes = part(2)
    const backup = JSON.parse(bytes)
    assert.match(bytes, /\n  "format"/)
    assert.match(metadata.name, /\.json$/)
    assert.ok(!metadata.name.includes('/'))
    assert.equal(metadata.mimeType, 'application/json')
    assert.equal(backup.format, 'mantu.trip')
    const sha256Checksum = createHash('sha256').update(bytes).digest('hex')
    assert.equal(metadata.appProperties.mantuHash, sha256Checksum)
    let file
    if (method === 'PATCH') {
      file = files.find((f) => f.id === url.pathname.split('/').at(-1))
      assert.ok(file)
      assert.equal(metadata.parents, undefined)
      if (missingOnPatch) {
        missingOnPatch = false
        files.splice(files.indexOf(file), 1)
        return new Response(null, { status: 404 })
      }
      Object.assign(file, metadata, { sha256Checksum })
    } else {
      assert.equal(method, 'POST')
      assert.equal(metadata.parents[0], folders.at(-1).id)
      file = created({ ...metadata, sha256Checksum })
      files.push(file)
    }
    uploads.push({ method, id: file.id, backup })
    return Response.json({ id: file.id })
  }
  return {
    folders,
    files,
    uploads,
    deleteOnPatch: () => {
      missingOnPatch = true
    },
    sync: (folderId) => uploadBackups(db, { userId: 1, folderId, accessToken, request }),
  }
}

test('导出仅包含本人可恢复的行程字段和当前封面，清理危险链接、邀请与其他账户数据', (t) => {
  const { db, put } = fixture(t)
  const jpeg = readFileSync(new URL('../public/photos/inari.jpg', import.meta.url))
  const token = 'upload_' + randomUUID()
  put(1, 'k', { cover: token })
  const store = db.prepare('INSERT INTO trip_covers VALUES (?,?,?,?,?)')
  store.run(2, 'k', token, null, Buffer.from('PRIVATE'))
  store.run(1, 'k', token, 1, Buffer.from('PRIVATE'))
  assert.throws(() => exportTrip(db, 1, 'k'), { status: 422 })
  store.run(1, 'k', token, null, jpeg)
  const backup = exportTrip(db, 1, 'k')
  assert.equal(exportTrip(db, 1, 'other'), null)
  assert.equal(backup.format, 'mantu.trip')
  assert.equal(backup.version, 1)
  const copy = portableTrip({ ...backup.trip, secret: 'PRIVATE', role: 'owner' }, 'copy', 42, 'spring')
  assert.deepEqual(copy, { ...backup.trip, id: 'copy', updatedAt: 42, cover: 'spring' })
  assert.equal(backup.trip.cover, 'data:image/jpeg;base64,' + jpeg.toString('base64'))
  assert.ok(!JSON.stringify(backup).includes(token))
  assert.doesNotMatch(JSON.stringify(backup), /PRIVATE/)
  const stop = backup.trip.days[0].stops[0]
  assert.equal(stop.start, '09:00')
  assert.match(stop.note, /早到/)
  assert.deepEqual(stop.guide.sources, [{ title: '来源', url: 'https://example.org/visit' }])
  assert.equal(stop.guide.noteLinks[0].title, '笔记')
  assert.deepEqual(backup.trip.checklist, [{ id: 'item', text: '带相机', done: true }])
  db.exec('UPDATE trip_covers SET jpeg=zeroblob(327681)')
  assert.throws(() => exportTrip(db, 1, 'k'), { status: 422 })
})

test('首次上传分页查询，按标记增量备份、更新改动、跳过未变行程且不删除云端记录', async (t) => {
  const { db, put } = fixture(t)
  const { folders, uploads, files, sync } = mockDrive(db)
  put(1, 'k2')
  const first = await sync()
  assert.deepEqual(first, { folderId: folders[0].id, uploaded: 2 })
  assert.equal(files.length, 2)
  assert.notEqual(files[0].appProperties.mantuTrip, files[1].appProperties.mantuTrip)
  assert.equal((await sync()).uploaded, 0)
  assert.equal(folders.length, 1)
  put(1, 'k', { title: '改名' })
  assert.equal((await sync(first.folderId)).uploaded, 1)
  assert.equal(uploads.at(-1).method, 'PATCH')
  assert.equal(uploads.at(-1).id, uploads[0].id)
  assert.equal(uploads.at(-1).backup.trip.title, '改名')
  files[0].sha256Checksum = 'changed'
  assert.equal((await sync(first.folderId)).uploaded, 1)
  db.exec('DELETE FROM trips WHERE owner=1')
  assert.equal((await sync()).uploaded, 0)
  assert.equal(files.length, 2)
})

test('已共享、已移除的文件与目录不会被复用，上传中途文件丢失则重建', async (t) => {
  const { db, put } = fixture(t)
  const { folders, files, sync, deleteOnPatch } = mockDrive(db)
  const initial = await sync('../../example.invalid')
  files[0].shared = true
  assert.equal((await sync(initial.folderId)).uploaded, 1)
  assert.equal(files.length, 2)
  files[1].trashed = true
  assert.equal((await sync(initial.folderId)).uploaded, 1)
  deleteOnPatch()
  put(1, 'k', { title: '新旅行' })
  assert.equal((await sync(initial.folderId)).uploaded, 1)
  assert.equal(files.length, 3)
  folders[0].shared = true
  const replacement = await sync(initial.folderId)
  assert.notEqual(initial.folderId, replacement.folderId)
  assert.equal(replacement.uploaded, 1)
  folders.at(-1).trashed = true
  assert.notEqual((await sync(replacement.folderId)).folderId, replacement.folderId)
  assert.equal(folders.length, 3)
})

test('终止任务、上游异常及列表不完整时停止上传，不暴露凭证和原始错误', async (t) => {
  const { db } = fixture(t)
  const run = (request, signal) =>
    uploadBackups(db, { userId: 1, accessToken: 'credential-value', request, signal })
  let calls = 0
  const request = async () => {
    calls++
    return Response.json({ files: [], incompleteSearch: true })
  }
  await assert.rejects(run(request, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(calls, 0)
  await assert.rejects(run(request), { status: 502 })
  assert.equal(calls, 1)
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(
      run(async () => new Response('credential-value', { status })),
      (e) => e.status === status && !e.message.includes('credential-value'),
    )
  }
  await assert.rejects(
    run(async () => {
      throw new Error('credential-value')
    }),
    (e) => e.status === 502 && !e.message.includes('credential-value'),
  )
})
