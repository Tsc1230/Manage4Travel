import { createHash, randomUUID } from 'node:crypto'
import { retainedUrl } from './web-evidence.mjs'
import { coverImage } from './images.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const failure = (status, message) => Object.assign(new Error(message), { status })
const array = (value) => (Array.isArray(value) ? value : [])
const builtIn = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) && !value.startsWith('upload_')
    ? value
    : undefined
const link = (value) => {
  const url = retainedUrl(value)
  if (!url || /(?:[?#&;]|%23|%26|%3f)invite(?:=|%3d)|\/invite\//i.test(url)) return
  return url
}
const text = (value) =>
  typeof value === 'string'
    ? value
        .replace(/https?:\/\/[^\s，。！？；）】」]+/giu, (raw) => link(raw) || '[私密链接已隐藏]')
        .replace(/(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{16,}|(?:^|\s)Bearer\s+\S{8,}/gi, '[密钥已隐藏]')
    : ''
const links = (rows) =>
  array(rows).flatMap((row) => {
    const url = link(row?.url)
    return url ? [{ title: text(row.title), url }] : []
  })
function guide(value, placeName) {
  if (typeof value?.text !== 'string') return
  const url = link(value.xiaohongshuUrl)
  return {
    text: text(value.text),
    sources: links(value.sources),
    noteLinks: links(value.noteLinks),
    searchedNotes: value.searchedNotes === true,
    xiaohongshuUrl:
      url && new URL(url).hostname === 'www.xiaohongshu.com'
        ? url
        : 'https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(placeName.toWellFormed()),
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : 0,
  }
}

function place(value) {
  return {
    name: text(value?.name),
    address: text(value?.address),
    lat: Number.isFinite(value?.lat) ? value.lat : null,
    lng: Number.isFinite(value?.lng) ? value.lng : null,
    photo: builtIn(value?.photo),
  }
}

function stop(value) {
  const location = place(value)
  return {
    ...location,
    id: text(value?.id),
    start: text(value?.start),
    end: text(value?.end),
    note: text(value?.note),
    mode: ['walk', 'bike', 'car', 'train'].includes(value?.mode) ? value.mode : 'walk',
    guide: guide(value?.guide, location.name),
  }
}

// Build a portable snapshot from an explicit field list. Do not export the
// account, invitations, membership data, conversation log or historical images.
export function exportTrip(db, userId, tripId) {
  const row = db.prepare('SELECT id,json,updated FROM trips WHERE owner=? AND id=?').get(userId, tripId)
  if (!row) return null
  const raw = JSON.parse(row.json)
  let cover = builtIn(raw.cover) || 'spring'
  if (typeof raw.cover === 'string' && raw.cover.startsWith('upload_')) {
    const file = db
      .prepare(
        'SELECT jpeg FROM trip_covers WHERE owner=? AND trip_id=? AND token=? AND last_version IS NULL AND length(jpeg)<=?',
      )
      .get(userId, tripId, raw.cover, 320 * 1024)
    if (!file) throw failure(422, '行程封面暂不可用，请重新选择封面。')
    cover = 'data:image/jpeg;base64,' + Buffer.from(file.jpeg).toString('base64')
    coverImage(cover)
  }
  return {
    format: 'mantu.trip',
    version: 1,
    trip: portableTrip(raw, row.id, row.updated, cover),
  }
}

// Called after the importer has validated the shape and decoded the cover.
// Rebuild the same field list in either direction, ignoring extra properties.
export function portableTrip(raw, id, updatedAt, cover) {
  return {
    id,
    title: text(raw.title),
    start: text(raw.start),
    updatedAt,
    destination: place(raw.destination),
    days: array(raw.days).map((day) => ({ stops: array(day?.stops).map(stop) })),
    checklist: array(raw.checklist).map((item) => ({
      id: text(item?.id),
      text: text(item?.text),
      done: item?.done === true,
    })),
    cover,
  }
}

const folderType = 'application/vnd.google-apps.folder'
const jsonType = 'application/json'
const fields = 'id,ownedByMe,shared,trashed,mimeType,parents,appProperties,sha256Checksum'
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id)
const privateItem = (item) =>
  validId(item?.id) && item.ownedByMe === true && item.shared === false && item.trashed === false

function drive(accessToken, request, signal) {
  // All API requests stay on this single Google origin. Neither stored IDs
  // nor file metadata can supply a host, path separator or redirect target.
  async function call({ method = 'GET', id, params, body, contentType = jsonType, upload = false }) {
    signal.throwIfAborted()
    if (id !== undefined && !validId(id)) throw failure(502, '备份文件编号无效。')
    const path = (upload ? '/upload' : '') + '/drive/v3/files' + (id ? '/' + id : '')
    const url = 'https://www.googleapis.com' + path + '?' + new URLSearchParams(params)
    let response
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(20000)])
    try {
      response = await request(url, {
        method,
        body,
        redirect: 'error',
        signal: timeout,
        headers: {
          Authorization: 'Bearer ' + accessToken,
          Accept: jsonType,
          ...(body && { 'Content-Type': contentType }),
        },
      })
      timeout.throwIfAborted()
      if (response.ok) {
        const result = await response.json()
        timeout.throwIfAborted()
        return result
      }
      await response.body?.cancel()
    } catch {
      signal.throwIfAborted()
      throw failure(timeout.aborted ? 504 : 502, 'Google 云端硬盘暂时无法连接，请稍后重试。')
    }
    throw failure(response.status, 'Google 云端硬盘请求失败，请检查授权与存储空间。')
  }

  async function list(q) {
    const items = []
    let pageToken
    do {
      const page = await call({
        params: {
          q: 'trashed = false and ' + q,
          spaces: 'drive',
          pageSize: 1000,
          fields: 'nextPageToken,incompleteSearch,files(' + fields + ')',
          ...(pageToken && { pageToken }),
        },
      })
      if (page?.incompleteSearch || !Array.isArray(page?.files))
        throw failure(502, '无法获取完整的云端备份列表。')
      items.push(...page.files.filter(privateItem))
      pageToken = page.nextPageToken
    } while (pageToken)
    return items
  }
  return { call, list }
}

function multipart(metadata, content) {
  const boundary = 'mantu-' + randomUUID()
  const part = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'
  return {
    contentType: 'multipart/related; boundary=' + boundary,
    body: part + JSON.stringify(metadata) + '\r\n' + part + content + '\r\n--' + boundary + '--\r\n',
  }
}

export async function uploadBackups(
  db,
  { userId, namespace = '', accessToken, folderId, request = fetch, signal },
) {
  if (!Number.isSafeInteger(userId) || userId < 1 || typeof accessToken !== 'string' || !accessToken.trim())
    throw failure(401, '请先将账号连接到 Google 云端硬盘。')
  const deadline = AbortSignal.timeout(180000)
  const limit = signal ? AbortSignal.any([signal, deadline]) : deadline
  const { call, list } = drive(accessToken, request, limit)
  const key = hash('mantu.trip.v1/' + namespace + '/' + userId)
  const marker = "appProperties has { key='mantuOwner' and value='" + key + "' }"
  // Discover the app-created folder even if the previous run stopped
  // before persisting its ID. Never reuse a folder by display name alone.
  const folders = (await list("mimeType='" + folderType + "' and " + marker)).filter(
    (f) => f.mimeType === folderType && f.appProperties?.mantuOwner === key,
  )
  let folder = folders.find((f) => f.id === folderId) || folders[0]
  if (!folder) {
    folder = await call({
      method: 'POST',
      params: { fields },
      body: JSON.stringify({
        name: '漫途 · 旅行备份',
        mimeType: folderType,
        appProperties: { mantuOwner: key },
      }),
    })
    if (!privateItem(folder) || folder.mimeType !== folderType || folder.appProperties?.mantuOwner !== key)
      throw failure(502, '无法确认备份文件夹的隐私设置。')
  }
  const saved = new Map()
  for (const item of await list("'" + folder.id + "' in parents and " + marker)) {
    if (
      item.mimeType === jsonType &&
      item.appProperties?.mantuOwner === key &&
      array(item.parents).includes(folder.id)
    )
      saved.set(item.appProperties.mantuTrip, item)
  }

  let uploaded = 0
  // Snapshot one trip at a time. Backups are never deleted when trips are removed.
  for (const { id } of db.prepare('SELECT id FROM trips WHERE owner=? ORDER BY id').all(userId)) {
    limit.throwIfAborted()
    const backup = exportTrip(db, userId, id)
    if (!backup) continue
    let content = JSON.stringify(backup, null, 2) + '\n'
    // Keep every file within the restore endpoint's upload limit.
    if (Buffer.byteLength(content) > 1536 * 1024) content = JSON.stringify(backup)
    if (Buffer.byteLength(content) > 1536 * 1024) throw failure(413, '该行程过大，请拆分后再备份。')
    const digest = hash(content),
      tripKey = hash(key + '/' + id)
    const previous = saved.get(tripKey)
    if (
      previous?.appProperties.mantuHash === digest &&
      (!previous.sha256Checksum || previous.sha256Checksum === digest)
    )
      continue
    const title =
      [...backup.trip.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim()].slice(0, 60).join('') || '旅行'
    const date = /^\d{4}-\d{2}-\d{2}$/.test(backup.trip.start) ? backup.trip.start + ' ' : ''
    const metadata = {
      name: date + title + ' · ' + tripKey.slice(0, 8) + '.json',
      mimeType: jsonType,
      appProperties: { mantuOwner: key, mantuTrip: tripKey, mantuHash: digest },
    }
    const write = (existing) =>
      call({
        upload: true,
        method: existing ? 'PATCH' : 'POST',
        id: existing?.id,
        params: { uploadType: 'multipart', fields: 'id' },
        ...multipart(existing ? metadata : { ...metadata, parents: [folder.id] }, content),
      })
    let result
    try {
      result = await write(previous)
    } catch (error) {
      if (!previous || error.status !== 404) throw error
      result = await write()
    }
    if (!validId(result?.id)) throw failure(502, '无法确认云端备份是否已保存。')
    uploaded++
  }
  return { folderId: folder.id, uploaded }
}
