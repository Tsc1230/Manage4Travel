// AI usage is booked at request start, on the Shanghai calendar day of the request.
// Only accounting metadata is retained here. No prompts, trip contents or API keys.
const costs = { chat: 1, guide: 3 }
const defaults = { admin: 100, member: 10 }
const shanghai = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const actions = {
  site: '调整全站每日额度',
  limit: '调整成员每日额度',
  suspend: '停用账号',
  resume: '恢复账号',
  revoke: '退出所有设备',
  'mail-settings': '修改邮件配置',
  'mail-test': '测试邮件发送',
}
const defaultLimit = (user) => (user.admin ? defaults.admin : defaults.member)
const validLimit = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000

export function createAdmin(db, { ApiError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_policy (
      id INTEGER PRIMARY KEY CHECK (id=1), points INTEGER NOT NULL CHECK(points>=0)
    );
    INSERT OR IGNORE INTO ai_policy(id,points) VALUES(1,200);
    CREATE TABLE IF NOT EXISTS ai_limits (
      owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      points INTEGER NOT NULL CHECK(points>=0)
    );
    CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY,
      owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
      kind TEXT NOT NULL CHECK(kind IN ('chat','guide')),
      points INTEGER NOT NULL CHECK(points>0),
      status TEXT NOT NULL CHECK(status IN ('pending','charged','refunded'))
    );
    CREATE INDEX IF NOT EXISTS usage_by_day ON ai_usage(day,owner,status,points);
    CREATE INDEX IF NOT EXISTS usage_pending ON ai_usage(started) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
      actor INTEGER REFERENCES users(id) ON DELETE SET NULL,
      target INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL, previous INTEGER, current INTEGER
    );
  `)

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function account(id, requireAdmin = false) {
    const user =
      id &&
      db
        .prepare(
          `SELECT u.id,u.admin,u.disabled,l.points FROM users u
      LEFT JOIN ai_limits l ON l.owner=u.id WHERE u.id=?`,
        )
        .get(id)
    if (!user) throw new ApiError(401, '请先登录')
    if (user.disabled) throw new ApiError(403, '账号已停用')
    if (requireAdmin && !user.admin) throw new ApiError(403, '仅管理员可操作')
    return user
  }
  const siteLimit = () => db.prepare('SELECT points FROM ai_policy WHERE id=1').get().points

  // The upstream request has a hard timeout well below this grace period.
  // Recover interrupted bookings after crashes without cancelling other workers.
  function recover(now) {
    db.prepare(
      `UPDATE ai_usage SET status='refunded', finished=?
      WHERE status='pending' AND started<?`,
    ).run(now, now - 10 * 60_000)
  }

  function balance(user, now) {
    const day = shanghai.format(now)
    recover(now)
    const { used, total } = db
      .prepare(
        `
      SELECT COALESCE(sum(points) FILTER (WHERE owner=?),0) AS used, COALESCE(sum(points),0) AS total
      FROM ai_usage WHERE day=? AND status!='refunded'`,
      )
      .get(user.id, day)
    const limit = user.points ?? defaultLimit(user)
    const remaining = Math.max(0, limit - used)
    const available = Math.min(remaining, Math.max(0, siteLimit() - total))
    const resetAt = Date.parse(day + 'T00:00:00+08:00') + 86_400_000
    return { day, limit, used, remaining, available, resetAt, costs }
  }

  function reserve(userId, kind) {
    if (typeof kind !== 'string' || !Object.hasOwn(costs, kind)) throw new ApiError(400, '无效的 AI 请求类型')
    // The read and insert share a write transaction across all SQLite connections.
    // Do not keep that transaction open while waiting for the external provider.
    const id = transaction(() => {
      const now = Date.now()
      const quota = balance(account(userId), now)
      const amount = costs[kind]
      if (!quota.limit) throw new ApiError(403, '此账号的 AI 功能已关闭，请联系管理员')
      if (quota.remaining < amount) throw new ApiError(429, `本次需要 ${amount} 点，今日个人额度不足`)
      if (quota.available < amount) throw new ApiError(429, '今日全站 AI 额度不足，请明天再试')
      return db
        .prepare(
          `INSERT INTO ai_usage(owner,day,started,kind,points,status)
        VALUES(?,?,?,?,?,'pending')`,
        )
        .run(userId, quota.day, now, kind, amount).lastInsertRowid
    })
    return (success) => {
      db.prepare(`UPDATE ai_usage SET status=?, finished=? WHERE id=? AND status='pending'`).run(
        success === true ? 'charged' : 'refunded',
        Date.now(),
        id,
      )
    }
  }

  function record(actor, action, target = null, previous = null, current = null) {
    db.prepare(
      `INSERT INTO admin_audit(at,actor,action,target,previous,current)
      VALUES(?,?,?,?,?,?)`,
    ).run(Date.now(), actor, action, target, previous, current)
  }

  function audit(actor, action) {
    account(actor, true)
    if (!['mail-settings', 'mail-test'].includes(action)) throw new ApiError(400, '未知管理操作')
    record(actor, action)
  }

  function dashboard() {
    const now = Date.now()
    const day = shanghai.format(now)
    recover(now)
    const members = db
      .prepare(
        `
      WITH spending AS (
        SELECT owner,sum(points) AS used FROM ai_usage
        WHERE day=? AND status!='refunded' GROUP BY owner
      ), active AS (
        SELECT owner,count(*) AS count FROM sessions WHERE expires>? GROUP BY owner
      )
      SELECT u.id,u.username,u.admin,u.disabled,u.email IS NOT NULL AS verified,
        l.points,coalesce(s.used,0) AS used,coalesce(a.count,0) AS sessions
      FROM users u LEFT JOIN ai_limits l ON l.owner=u.id
      LEFT JOIN spending s ON s.owner=u.id LEFT JOIN active a ON a.owner=u.id
      ORDER BY u.admin DESC, u.id DESC`,
      )
      .all(day, now)
      .map((m) => ({
        id: m.id,
        username: m.username,
        admin: !!m.admin,
        verified: !!m.verified,
        disabled: !!m.disabled,
        limit: m.points ?? defaultLimit(m),
        custom: m.points !== null,
        used: m.used,
        sessions: m.sessions,
      }))
    const usage = db
      .prepare(
        `
      SELECT u.username,q.started AS at,q.kind,q.points,q.status FROM ai_usage q
      JOIN users u ON q.owner=u.id ORDER BY q.id DESC LIMIT 50`,
      )
      .all()
    const history = db
      .prepare(
        `
      SELECT a.at,s.username AS actor,t.username AS target,a.action,a.previous,a.current
      FROM admin_audit a LEFT JOIN users s ON s.id=a.actor LEFT JOIN users t ON t.id=a.target
      ORDER BY a.id DESC LIMIT 50`,
      )
      .all()
      .map((row) => ({ ...row, label: actions[row.action] }))
    const { trips, tripBytes } = db
      .prepare(
        `
      SELECT count(*) AS trips,coalesce(sum(length(CAST(json AS BLOB))),0) AS tripBytes FROM trips`,
      )
      .get()
    const dbBytes =
      db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size
    const healthy = db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok'
    const used = members.reduce((sum, m) => sum + m.used, 0)
    return {
      day,
      costs,
      defaults,
      limit: siteLimit(),
      used,
      members,
      usage,
      history,
      stats: { trips, tripBytes, dbBytes, healthy },
    }
  }

  function editMember(actor, id, body) {
    const target = db.prepare('SELECT id,admin,disabled FROM users WHERE id=?').get(id)
    if (!target) throw new ApiError(404, '找不到此成员')
    const keys = Object.keys(body)
    if (
      !keys.length ||
      keys.some((k) => !['limit', 'disabled', 'revoke'].includes(k)) ||
      ('limit' in body && body.limit !== null && !validLimit(body.limit)) ||
      ('disabled' in body && typeof body.disabled !== 'boolean') ||
      ('revoke' in body && body.revoke !== true)
    ) {
      throw new ApiError(400, '请检查成员设置')
    }
    if ((actor === id || target.admin) && ('disabled' in body || body.revoke)) {
      throw new ApiError(403, '不能停用管理员或将其强制退出')
    }
    if ('limit' in body) {
      const old = db.prepare('SELECT points FROM ai_limits WHERE owner=?').get(id)?.points ?? null
      if (old !== body.limit) {
        if (body.limit === null) db.prepare('DELETE FROM ai_limits WHERE owner=?').run(id)
        else
          db.prepare(
            `INSERT INTO ai_limits(owner,points) VALUES(?,?)
          ON CONFLICT(owner) DO UPDATE SET points=excluded.points`,
          ).run(id, body.limit)
        record(actor, 'limit', id, old, body.limit)
      }
    }
    if ('disabled' in body && !!target.disabled !== body.disabled) {
      db.prepare('UPDATE users SET disabled=? WHERE id=?').run(Number(body.disabled), id)
      record(actor, body.disabled ? 'suspend' : 'resume', id)
    }
    if (body.disabled || body.revoke) {
      db.prepare('DELETE FROM sessions WHERE owner=?').run(id)
      if (body.revoke) record(actor, 'revoke', id)
    }
  }

  function handle({ method, path, user, body }) {
    if (method === 'GET' && path === '/api/quota') return balance(account(user?.id), Date.now())
    if (method === 'GET' && path === '/api/admin') {
      account(user?.id, true)
      return dashboard()
    }
    const member = path.match(/^\/api\/admin\/members\/([1-9]\d*)$/)
    if (method !== 'POST' || (!member && path !== '/api/admin/settings')) return undefined
    transaction(() => {
      const { id } = account(user?.id, true)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, '请求格式错误')
      if (member) return editMember(id, Number(member[1]), body)
      if (!validLimit(body.limit) || Object.keys(body).length !== 1) {
        throw new ApiError(400, '每日额度应为 0 至 1000000 之间的整数')
      }
      const old = siteLimit()
      if (old === body.limit) return
      db.prepare('UPDATE ai_policy SET points=? WHERE id=1').run(body.limit)
      record(id, 'site', null, old, body.limit)
    })
    return dashboard()
  }

  function disabled(id) {
    const user = account(id)
    return siteLimit() === 0 || (user.points ?? defaultLimit(user)) === 0
  }

  return { handle, reserve, audit, disabled }
}
