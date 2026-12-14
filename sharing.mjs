import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { coverImage } from './images.mjs'
import { exportTrip, portableTrip } from './drive-upload.mjs'

const dayMs = 86400000
const hash = (value) => createHash('sha256').update(value).digest('hex')
const publicId = (owner, id) => 'shared_' + owner + '_' + id
const validId = /^[a-zA-Z0-9_-]{1,100}$/
const roleOk = (role) => role === 'editor' || role === 'viewer'
const contentOk = (s, n, required = false) =>
  typeof s === 'string' &&
  s.isWellFormed() &&
  s.length <= n &&
  (!required || !!s.trim()) &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)
const fileOk = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{0,80}$/.test(s)
const timeOk = (s) => typeof s === 'string' && /^(?:([01]\d|2[0-3]):[0-5]\d)?$/.test(s)
const placeOk = (p) =>
  contentOk(p?.name, 250, true) &&
  contentOk(p.address, 1000) &&
  Number.isFinite(p.lat) &&
  Math.abs(p.lat) <= 90 &&
  Number.isFinite(p.lng) &&
  Math.abs(p.lng) <= 180 &&
  (p.photo === undefined || fileOk(p.photo))

function safeLink(s) {
  if (!contentOk(s, 4096) || !URL.canParse(s)) return false
  const url = new URL(s)
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
}
function linksOk(links) {
  return (
    Array.isArray(links) &&
    links.length <= 50 &&
    links.every((l) => contentOk(l?.title, 400) && safeLink(l.url))
  )
}
function guideOk(g) {
  return (
    contentOk(g?.text, 20000) &&
    linksOk(g.sources) &&
    Number.isSafeInteger(g.createdAt) &&
    (g.noteLinks === undefined || linksOk(g.noteLinks)) &&
    (g.searchedNotes === undefined || typeof g.searchedNotes === 'boolean') &&
    safeLink(g.xiaohongshuUrl) &&
    new URL(g.xiaohongshuUrl).hostname === 'www.xiaohongshu.com'
  )
}

// A private legacy record may be sparse. Only send complete, renderable plans to collaborators.
// User-written text is rendered as text by the client. Paths, URLs, modes and coordinates are constrained.
function shareable(t) {
  if (
    !contentOk(t.title, 300, true) ||
    !placeOk(t.destination) ||
    !fileOk(t.cover) ||
    !contentOk(t.start, 10) ||
    !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(t.start) ||
    !Number.isFinite(Date.parse(t.start)) ||
    new Date(t.start).toISOString().slice(0, 10) !== t.start ||
    !Array.isArray(t.days) ||
    !t.days.length ||
    t.days.length > 60 ||
    !Array.isArray(t.checklist) ||
    t.checklist.length > 500
  )
    return false
  const ids = new Set()
  const unique = (id) => {
    if (!contentOk(id, 120, true) || ids.has(id)) return false
    ids.add(id)
    return true
  }
  if (!t.checklist.every((c) => unique(c?.id) && contentOk(c.text, 1000) && typeof c.done === 'boolean'))
    return false
  ids.clear()
  return t.days.every(
    (day) =>
      Array.isArray(day?.stops) &&
      day.stops.every(
        (s) =>
          unique(s?.id) &&
          ids.size <= 1000 &&
          placeOk(s) &&
          contentOk(s.note, 5000) &&
          timeOk(s.start) &&
          timeOk(s.end) &&
          (!s.start || !s.end || s.start < s.end) &&
          ['walk', 'bike', 'car', 'train'].includes(s.mode) &&
          (s.guide === undefined || guideOk(s.guide)),
      ),
  )
}

function setup(db) {
  const columns = db
    .prepare('PRAGMA table_info(trips)')
    .all()
    .map((c) => c.name)
  if (!columns.includes('version')) {
    // Reserve the routing namespace even if a legacy client created an identically named private plan.
    for (const row of db.prepare("SELECT owner,id,json FROM trips WHERE id GLOB 'shared_*'").all()) {
      const id = randomUUID()
      db.prepare('UPDATE trips SET id=?,json=? WHERE owner=? AND id=?').run(
        id,
        JSON.stringify({ ...JSON.parse(row.json), id }),
        row.owner,
        row.id,
      )
    }
    db.exec('ALTER TABLE trips ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
  }
  if (!columns.includes('edited_by'))
    db.exec('ALTER TABLE trips ADD COLUMN edited_by INTEGER REFERENCES users(id) ON DELETE SET NULL')
  db.exec(`
    CREATE INDEX IF NOT EXISTS trip_revisions ON trips(owner,id,updated,version,edited_by);
    CREATE TABLE IF NOT EXISTS trip_members(
      owner INTEGER NOT NULL, trip_id TEXT NOT NULL,
      member INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('viewer','editor')),
      PRIMARY KEY(owner,trip_id,member), CHECK(owner<>member),
      FOREIGN KEY(owner,trip_id) REFERENCES trips(owner,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS memberships ON trip_members(member);
    CREATE TABLE IF NOT EXISTS trip_invites(
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL, trip_id TEXT NOT NULL,
      member INTEGER REFERENCES users(id) ON DELETE CASCADE, email TEXT, token_hash TEXT UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('viewer','editor')), created INTEGER NOT NULL, expires INTEGER NOT NULL,
      CHECK((member IS NULL) <> (email IS NULL)), CHECK(owner<>member),
      UNIQUE(owner,trip_id,member), UNIQUE(owner,trip_id,email),
      FOREIGN KEY(owner,trip_id) REFERENCES trips(owner,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS invite_expiry ON trip_invites(expires);
    CREATE INDEX IF NOT EXISTS invite_member ON trip_invites(member,expires);
    CREATE INDEX IF NOT EXISTS invite_email ON trip_invites(email,expires);
    CREATE TABLE IF NOT EXISTS trip_invite_limits(
      owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, recipient TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invite_limits_time ON trip_invite_limits(created);
    CREATE TABLE IF NOT EXISTS trip_history(
      owner INTEGER NOT NULL, trip_id TEXT NOT NULL, version INTEGER NOT NULL,
      edited_by INTEGER REFERENCES users(id) ON DELETE SET NULL, updated INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(owner,trip_id,version),
      FOREIGN KEY(owner,trip_id) REFERENCES trips(owner,id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS trip_covers(
      token TEXT PRIMARY KEY, owner INTEGER NOT NULL, trip_id TEXT NOT NULL,
      jpeg BLOB NOT NULL, last_version INTEGER,
      FOREIGN KEY(owner,trip_id) REFERENCES trips(owner,id) ON DELETE CASCADE,
      FOREIGN KEY(owner,trip_id,last_version) REFERENCES trip_history(owner,trip_id,version) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS current_cover ON trip_covers(owner,trip_id) WHERE last_version IS NULL;
    CREATE INDEX IF NOT EXISTS cover_history ON trip_covers(owner,trip_id,last_version);
  `)
}

export function createSharing(db, { ApiError, enqueue, publicUrl, mailReady = () => false }) {
  const fail = (code, message) => {
    throw new ApiError(code, message)
  }
  const notFound = () => fail(404, '行程不存在或已取消共享')
  const conflict = () => fail(409, '行程已有新版本，请刷新后再编辑')
  const get = (sql, ...params) => db.prepare(sql).get(...params)
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const run = (sql, ...params) => db.prepare(sql).run(...params)
  function atomic(fn) {
    // SAVEPOINT also works when registration already owns a transaction.
    db.exec('SAVEPOINT mantu_sharing')
    try {
      const result = fn()
      db.exec('RELEASE mantu_sharing')
      return result
    } catch (error) {
      db.exec('ROLLBACK TO mantu_sharing; RELEASE mantu_sharing')
      throw error
    }
  }
  atomic(() => setup(db))
  function active(user) {
    const account = user?.id && get('SELECT id,username,email,disabled FROM users WHERE id=?', user.id)
    if (!account || account.disabled) fail(401, '请先登录')
    return account
  }
  // Never trust the requested owner, role, or client-provided decorations.
  // The two branches are disjoint (a member cannot be the owner). Start with the
  // viewer's own keys and memberships rather than scanning everyone else's plans.
  const visible = (
    fields,
  ) => `SELECT ${fields},o.username AS ownerName,coalesce(e.username,o.username) AS editedBy,
       v.role AS role,
       (EXISTS(SELECT 1 FROM trip_members WHERE owner=t.owner AND trip_id=t.id) OR
        EXISTS(SELECT 1 FROM trip_invites WHERE owner=t.owner AND trip_id=t.id AND expires>?)) AS shared
     FROM (SELECT owner,id,'owner' AS role FROM trips WHERE owner=?
           UNION ALL SELECT owner,trip_id,role FROM trip_members WHERE member=?) v
     JOIN trips t ON t.owner=v.owner AND t.id=v.id
     JOIN users o ON o.id=t.owner
     LEFT JOIN users e ON e.id=t.edited_by
     WHERE o.disabled=0`
  const newest = ' ORDER BY t.updated DESC,t.rowid DESC'
  const revisions = db.prepare(visible('t.owner,t.id,t.updated,t.version') + newest)
  const plans = db.prepare(visible('t.*') + newest)
  const listTrips = (user, now) => plans.all(now, user.id, user.id).map(decorate)
  function decorate(row) {
    const { owner, id, role, ownerName, editedBy, version, updated, shared } = row
    return {
      ...JSON.parse(row.json),
      id: role === 'owner' ? id : publicId(owner, id),
      role,
      ownerName,
      editedBy,
      version,
      updatedAt: updated,
      shared: !!shared,
    }
  }
  function lookup(user, ref, create = false) {
    const shared = ref.match(/^shared_([1-9]\d{0,15})_([a-zA-Z0-9_-]{1,100})$/)
    const owner = shared ? Number(shared[1]) : user.id
    const id = shared ? shared[2] : ref
    if (
      !validId.test(id) ||
      id.startsWith('shared_') ||
      !Number.isSafeInteger(owner) ||
      (shared && owner === user.id)
    )
      notFound()
    const row = get(visible('t.*') + ' AND t.owner=? AND t.id=?', Date.now(), user.id, user.id, owner, id)
    if (!row && (!create || shared)) notFound()
    return row ?? { owner, id, role: 'owner', version: 0 }
  }
  // A null last_version denotes the live cover. A replaced image is retained
  // only for its last historical revision, then removed by the foreign key.
  function readCover(user, token) {
    const row = get(
      `SELECT c.jpeg FROM trip_covers c JOIN users u ON u.id=c.owner
       WHERE c.token=? AND c.last_version IS NULL AND u.disabled=0 AND
         (c.owner=? OR EXISTS(SELECT 1 FROM trip_members m
          WHERE m.owner=c.owner AND m.trip_id=c.trip_id AND m.member=?))`,
      token,
      user.id,
      user.id,
    )
    return row?.jpeg ?? notFound()
  }
  function changeCover({ owner, id, version }, token, jpeg, restoring) {
    const current = get(
      'SELECT token FROM trip_covers WHERE owner=? AND trip_id=? AND last_version IS NULL',
      owner,
      id,
    )
    if (current?.token === token) return
    if (current) run('UPDATE trip_covers SET last_version=? WHERE token=?', version, current.token)
    if (jpeg) {
      const { used } = get('SELECT coalesce(sum(length(jpeg)),0) AS used FROM trip_covers WHERE owner=?', owner)
      if (used + jpeg.length > 32 * 1024 * 1024) fail(413, '封面存储空间已满，请先使用内置封面')
      run('INSERT INTO trip_covers(token,owner,trip_id,jpeg) VALUES(?,?,?,?)', token, owner, id, jpeg)
    } else if (token?.startsWith('upload_')) {
      if (
        !restoring ||
        !run(
          'UPDATE trip_covers SET last_version=NULL WHERE owner=? AND trip_id=? AND token=?',
          owner,
          id,
          token,
        ).changes
      )
        fail(400, '自定义封面不可用，请重新上传')
    }
  }
  function save(user, ref, row, body, restoring = false) {
    if (row.role === 'viewer') fail(403, '你只有查看权限')
    if ((row.shared || body.version !== undefined) && body.version !== row.version) conflict()
    if (
      body.id !== ref ||
      !contentOk(body.title, 300, true) ||
      !Array.isArray(body.days) ||
      body.days.some((d) => !Array.isArray(d?.stops))
    )
      fail(400, '请检查行程名称、日期和地点')
    let jpeg
    if (typeof body.cover === 'string' && body.cover.startsWith('data:')) {
      jpeg = coverImage(body.cover)
      body = { ...body, cover: 'upload_' + randomUUID() }
    }
    if (body.cover !== undefined && !fileOk(body.cover)) fail(400, '旅行封面无效，请重新选择')
    if (row.shared && !shareable(body)) fail(400, '请检查共享行程的日期、地点和清单')
    const { owner, id, version } = row
    const { used, last } = get(
      `SELECT coalesce(sum(length(cast(json AS BLOB))) FILTER (WHERE id<>?),0) AS used,
      coalesce(max(updated),0) AS last FROM trips WHERE owner=?`,
      id,
      owner,
    )
    const updatedAt = Math.max(Date.now(), last + 1)
    const data = { ...body, id, updatedAt }
    for (const k of ['role', 'version', 'ownerName', 'editedBy', 'shared']) delete data[k]
    let json
    try {
      json = JSON.stringify(data)
    } catch {
      fail(400, '行程数据格式错误')
    }
    if (Buffer.byteLength(json) > 1048576 || used + Buffer.byteLength(json) > 16 * 1048576)
      fail(413, '已达到行程存储上限')
    if (!get('SELECT json_valid(?) AS ok', json).ok) fail(400, '行程数据格式错误')
    if (version) {
      run(
        'INSERT INTO trip_history(owner,trip_id,version,edited_by,updated,json) VALUES(?,?,?,?,?,?)',
        owner,
        id,
        version,
        row.edited_by ?? owner,
        row.updated,
        row.json,
      )
      changeCover(row, data.cover, jpeg, restoring)
      run('DELETE FROM trip_history WHERE owner=? AND trip_id=? AND version<=?', owner, id, version - 8)
      // The live quota alone cannot bound old copies of plans that have since been shortened.
      run(
        `DELETE FROM trip_history WHERE rowid IN (
        SELECT rid FROM (SELECT rowid AS rid,sum(length(cast(json AS BLOB))) OVER
          (ORDER BY updated DESC,rowid DESC) AS total FROM trip_history WHERE owner=?) WHERE total>?
        )`,
        owner,
        16 * 1048576,
      )
      const updated = run(
        `UPDATE trips SET json=?,updated=?,edited_by=?,version=version+1
        WHERE owner=? AND id=? AND version=?`,
        json,
        updatedAt,
        user.id,
        owner,
        id,
        version,
      )
      if (!updated.changes) conflict()
    } else {
      run(
        'INSERT INTO trips(owner,id,json,updated,edited_by) VALUES(?,?,?,?,?)',
        owner,
        id,
        json,
        updatedAt,
        user.id,
      )
      changeCover(row, data.cover, jpeg, restoring)
    }
    return { trip: decorate(lookup(user, ref)) }
  }

  function panel(row) {
    const { owner, id, role, ownerName } = row
    const members = [
      { id: owner, username: ownerName, role: 'owner' },
      ...all(
        `SELECT u.id,u.username,m.role FROM trip_members m
      JOIN users u ON u.id=m.member WHERE m.owner=? AND m.trip_id=? ORDER BY u.username`,
        owner,
        id,
      ),
    ]
    const invitations =
      role !== 'owner'
        ? []
        : all(
            `SELECT i.id,i.email,i.role,i.expires AS expiresAt,u.username
      FROM trip_invites i LEFT JOIN users u ON u.id=i.member
      WHERE i.owner=? AND i.trip_id=? AND i.expires>? ORDER BY i.created DESC`,
            owner,
            id,
            Date.now(),
          ).map((i) =>
            i.email
              ? { id: i.id, email: i.email, role: i.role, expiresAt: i.expiresAt }
              : { id: i.id, username: i.username, role: i.role, expiresAt: i.expiresAt },
          )
    const history =
      role !== 'owner'
        ? []
        : all(
            `SELECT h.version,json_extract(h.json,'$.title') AS title,h.updated AS updatedAt,
      coalesce(u.username,?) AS editedBy FROM trip_history h LEFT JOIN users u ON u.id=h.edited_by
      WHERE h.owner=? AND h.trip_id=? ORDER BY h.version DESC`,
            ownerName,
            owner,
            id,
          )
    return { members, invitations, history, mailReady: !!mailReady() }
  }

  function invite(row, body) {
    const { owner, id } = row
    const { role } = body
    if (!roleOk(role)) fail(400, '请选择编辑或查看权限')
    const username =
      typeof body.username === 'string' ? body.username.trim().normalize('NFKC').toLowerCase() : ''
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    if (
      !!username === !!email ||
      username.length > 128 ||
      (email &&
        (email.length > 254 || !/^[a-z0-9._+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}$/.test(email)))
    )
      fail(400, '请填写正确的用户名或邮箱')
    const target = username
      ? get('SELECT id,email,disabled FROM users WHERE name_key=?', username)
      : get('SELECT id,email,disabled FROM users WHERE lower(email)=?', email)
    if ((username && !target) || target?.disabled) fail(404, '未找到可邀请的账号')
    if (target?.id === owner) fail(400, '不能邀请自己')
    if (
      target &&
      get('SELECT 1 FROM trip_members WHERE owner=? AND trip_id=? AND member=?', owner, id, target.id)
    ) {
      fail(409, '对方已经是行程成员')
    }
    if (!shareable(JSON.parse(row.json))) fail(400, '请先补全行程日期、目的地和地点信息')
    const now = Date.now()
    run('DELETE FROM trip_invites WHERE expires<=?', now)
    if (
      get(
        'SELECT 1 FROM trip_invites WHERE owner=? AND trip_id=? AND (member=? OR email=?)',
        owner,
        id,
        target?.id ?? null,
        email || target?.email?.toLowerCase() || null,
      )
    )
      fail(409, '邀请已发出，请等待对方接受')
    const mailing = !!email && mailReady()
    if (email && !mailing && !target) fail(503, '暂未配置发信服务，可通过用户名邀请已注册的好友')
    const recipient = hash(target ? 'user:' + target.id : 'email:' + email)
    run('DELETE FROM trip_invite_limits WHERE created<=?', now - dayMs)
    const counts = get(
      `SELECT count(*) AS daily,count(*) FILTER(WHERE created>?) AS hourly,
      count(*) FILTER(WHERE recipient=?) AS repeated FROM trip_invite_limits WHERE owner=?`,
      now - 3600000,
      recipient,
      owner,
    )
    if (
      counts.daily >= 40 ||
      counts.hourly >= 12 ||
      counts.repeated >= 4 ||
      get('SELECT count(*) AS n FROM trip_invite_limits WHERE recipient=?', recipient).n >= 20
    ) {
      fail(429, '邀请次数过多，请稍后再试')
    }
    run('INSERT INTO trip_invite_limits(owner,recipient,created) VALUES(?,?,?)', owner, recipient, now)

    const token = mailing ? randomBytes(32).toString('base64url') : null
    const { lastInsertRowid: inviteId } = run(
      `INSERT INTO trip_invites(owner,trip_id,member,email,role,token_hash,created,expires)
      VALUES(?,?,?,?,?,?,?,?)`,
      owner,
      id,
      username ? target.id : null,
      email || null,
      role,
      token && hash(token),
      now,
      now + 7 * dayMs,
    )
    if (mailing) {
      const base = typeof publicUrl === 'function' ? publicUrl() : publicUrl
      if (!base || !URL.canParse(base) || !['http:', 'https:'].includes(new URL(base).protocol))
        fail(503, '暂未配置邀请链接')
      const link = new URL('/#invite=' + token, base).href
      const text =
        '你收到了一份漫途旅行协作邀请。\n\n点击下方链接查看行程名称与邀请人。登录或注册后，即可接受邀请。\n' +
        link +
        '\n\n此链接 7 天内有效，仅限使用一次，请勿转发。若不认识邀请人，请忽略此邮件。'
      enqueue({ to: email, subject: '漫途旅行协作邀请', text, kind: 'invite', actor: owner, inviteId })
    }
    return { ok: true, channel: mailing ? 'email' : 'inbox' }
  }

  const pendingFrom = ` FROM trip_invites i JOIN trips t ON t.owner=i.owner AND t.id=i.trip_id
    JOIN users u ON u.id=i.owner WHERE u.disabled=0 AND i.expires>?`
  const pending = `SELECT i.*, u.username AS ownerName, json_extract(t.json,'$.title') AS title` + pendingFrom
  const recipientFilter = ' AND (i.member=? OR i.email=lower(?))'
  const recipientList = recipientFilter + ' ORDER BY i.created DESC,i.id DESC'
  const invitations = db.prepare(pending + recipientList)
  const invitationRevisions = db.prepare(
    'SELECT i.id,i.role,i.expires,u.username,t.updated,t.version' + pendingFrom + recipientList,
  )
  const listInvitations = (user, now) =>
    invitations.all(now, user.id, user.email).map((i) => ({ id: i.id, ...summary(i) }))

  // Derive a weak validator from the visible revisions and effective permissions.
  // Use one read snapshot and one clock value, including for invitation expiry.
  // A matching poll never fetches or parses the potentially large trip JSON.
  function sync(session, ifNoneMatch) {
    return atomic(() => {
      const user = active(session)
      const now = Date.now()
      const stamp = [
        user.id,
        revisions.all(now, user.id, user.id),
        invitationRevisions.all(now, user.id, user.email),
      ]
      const etag = 'W/"' + hash(JSON.stringify(stamp)) + '"'
      if (etag === ifNoneMatch) return { etag, data: null }
      return { etag, data: { trips: listTrips(user, now), invitations: listInvitations(user, now) } }
    })
  }
  const invalidToken = () => fail(410, '邀请已失效或已被使用，请联系行程创建者重新邀请')
  function fromToken(token) {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) invalidToken()
    return get(pending + ' AND i.token_hash=?', Date.now(), hash(token)) || invalidToken()
  }
  function fromInbox(user, id) {
    if (!Number.isSafeInteger(id) || id < 1) fail(400, '请指定邀请')
    return get(pending + recipientFilter + ' AND i.id=?', Date.now(), user.id, user.email, id) || invalidToken()
  }
  function summary(i) {
    return { title: i.title, ownerName: i.ownerName, role: i.role, expiresAt: i.expires }
  }
  const registrationEmail = (token) => fromToken(token).email
  function join(user, i) {
    if (i.owner === user.id) fail(403, '不能接受自己的邀请')
    if (i.email) {
      if (user.email && user.email.toLowerCase() !== i.email) fail(403, '请登录收到邀请的邮箱对应的账号')
      if (!user.email) {
        if (get('SELECT 1 FROM users WHERE lower(email)=?', i.email))
          fail(409, '邮箱已绑定账号，请使用该账号登录')
        run('UPDATE users SET email=? WHERE id=?', i.email, user.id)
      }
    } else if (i.member !== user.id) fail(403, '请登录受邀账号')
    const { owner, trip_id: id } = i
    if (get('SELECT 1 FROM trip_members WHERE owner=? AND trip_id=? AND member=?', owner, id, user.id)) {
      fail(409, '你已经是行程成员')
    }
    run('INSERT INTO trip_members(owner,trip_id,member,role) VALUES(?,?,?,?)', owner, id, user.id, i.role)
    run(
      'DELETE FROM trip_invites WHERE owner=? AND trip_id=? AND (member=? OR email=lower(?))',
      owner,
      id,
      user.id,
      i.email || user.email,
    )
    return { tripId: publicId(owner, id) }
  }
  const accept = (user, token) => atomic(() => join(active(user), fromToken(token)))

  function route({ method, path, body = {}, user: session }) {
    if (path === '/api/invitations/preview' && method === 'POST') {
      const i = fromToken(body.token)
      return { ...summary(i), email: i.email[0] + '***' + i.email.slice(i.email.indexOf('@')) }
    }
    const user = active(session)
    const backup = method === 'GET' && path.match(/^\/api\/backups\/([a-zA-Z0-9_-]{1,100})$/)
    if (backup) {
      const snapshot = exportTrip(db, user.id, backup[1])
      if (!snapshot) fail(404, '未找到可备份的行程')
      return snapshot
    }
    if (method === 'POST' && path === '/api/backups/restore') {
      const source = body.trip
      if (body.format !== 'mantu.trip' || body.version !== 1 || typeof source?.cover !== 'string')
        fail(400, '请使用漫途导出的行程备份文件')
      const { cover } = source
      const clean = { ...source, cover: cover.startsWith('data:') ? 'spring' : cover }
      if (!cover || cover.startsWith('upload_') || !shareable(clean))
        fail(400, '备份中的日期、地点、清单或封面无效')
      // Always create a new private trip. Never trust the ID, role or ACL inside a file.
      const id = randomUUID()
      const draft = portableTrip(clean, id, Date.now(), clean.cover)
      if (!shareable(draft)) fail(400, '备份中的行程内容无效')
      return save(user, id, lookup(user, id, true), { ...draft, cover, version: 0 })
    }
    if (method === 'GET' && path === '/api/invitations') {
      return { invitations: listInvitations(user, Date.now()) }
    }
    if (method === 'POST' && path === '/api/invitations/accept') {
      return join(user, body.token !== undefined ? fromToken(body.token) : fromInbox(user, body.id))
    }
    if (method === 'POST' && path === '/api/invitations/decline') {
      run('DELETE FROM trip_invites WHERE id=?', fromInbox(user, body.id).id)
      return { ok: true }
    }
    if (method === 'GET' && path === '/api/trips') {
      return { trips: listTrips(user, Date.now()) }
    }
    const match = path.match(
      /^\/api\/trips\/([a-zA-Z0-9_-]{1,130})(?:\/(sharing|invite|leave|restore|members|invitations)(?:\/([1-9]\d{0,15}))?)?$/,
    )
    if (!match) return
    const [, ref, action, target] = match
    const row = lookup(user, ref, method === 'PUT' && !action)
    const { owner, id, role } = row
    if (!action) {
      if (method === 'GET') return { trip: decorate(row) }
      if (method === 'PUT') return save(user, ref, row, body)
      if (method === 'DELETE') {
        if (role !== 'owner') fail(403, '只有创建者可以删除行程')
        run('DELETE FROM trips WHERE owner=? AND id=?', owner, id)
        return { ok: true }
      }
      return
    }
    if (!!target !== ['members', 'invitations'].includes(action)) return
    if (action === 'sharing' && method === 'GET') return panel(row)
    if (action === 'leave' && method === 'POST') {
      if (role === 'owner') fail(403, '创建者不能退出自己的行程')
      run('DELETE FROM trip_members WHERE owner=? AND trip_id=? AND member=?', owner, id, user.id)
      return { ok: true }
    }
    if (role !== 'owner') fail(403, '仅行程创建者可管理协作和历史版本')
    if (action === 'invite' && method === 'POST') return invite(row, body)
    if (action === 'restore' && method === 'POST') {
      if (body.version !== row.version) conflict()
      if (!Number.isSafeInteger(body.restoreVersion)) fail(400, '请选择要恢复的版本')
      const past = get(
        'SELECT json FROM trip_history WHERE owner=? AND trip_id=? AND version=?',
        owner,
        id,
        body.restoreVersion,
      )
      if (!past) fail(404, '找不到此历史版本')
      return save(user, ref, row, { ...JSON.parse(past.json), version: row.version }, true)
    }
    if (action === 'invitations' && method === 'DELETE') {
      run('DELETE FROM trip_invites WHERE owner=? AND trip_id=? AND id=?', owner, id, Number(target))
      return { ok: true }
    }
    if (action === 'members' && (method === 'PATCH' || method === 'DELETE')) {
      if (method === 'PATCH' && !roleOk(body.role)) fail(400, '请选择编辑或查看权限')
      const where = ' WHERE owner=? AND trip_id=? AND member=?'
      const args = [owner, id, Number(target)]
      const result =
        method === 'PATCH'
          ? run('UPDATE trip_members SET role=?' + where, body.role, ...args)
          : run('DELETE FROM trip_members' + where, ...args)
      if (!result.changes) fail(404, '未找到该成员')
      return { ok: true }
    }
  }
  function handle(request) {
    if (!/^\/api\/(trips|invitations|backups)(?:\/|$)/.test(request.path)) return
    return request.method === 'GET' ? route(request) : atomic(() => route(request))
  }
  return { handle, registrationEmail, accept, sync, readCover }
}
