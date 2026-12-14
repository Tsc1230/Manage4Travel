import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import nodemailer from 'nodemailer'

const providers = {
  163: ['smtp.163.com', 465],
  126: ['smtp.126.com', 465],
  qq: ['smtp.qq.com', 465],
  gmail: ['smtp.gmail.com', 465],
  outlook: ['smtp.office365.com', 587],
  aliyun: ['smtp.aliyun.com', 465],
  exmail: ['smtp.exmail.qq.com', 465],
}
const minute = 60000,
  day = minute * 1440
const normalize = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
function address(v) {
  const input = normalize(v)
  if (input.length > 254 || !/^[a-z0-9_+.-]+@[a-z0-9.-]+\.[a-z]{2,63}$/.test(input)) return ''
  return input
}
const clean = (v, len = 120) =>
  String(v || '')
    .replace(/[\r\n\x00-\x1f]/g, ' ')
    .slice(0, len)
const masked = (v) => v.replace(/^(.).*(@.*)$/, '$1***$2')
export function smtpTransport({ provider, email, pass }) {
  const [host, port] = providers[provider]
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: true,
    auth: { user: email, pass },
    connectionTimeout: 9000,
    greetingTimeout: 9000,
    socketTimeout: 15000,
    disableFileAccess: true,
    disableUrlAccess: true,
    tls: { minVersion: 'TLSv1.2' },
  })
}
function localClock(when, zone) {
  const f = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const [date, time] = f.format(when).split(' ')
  return { date, time }
}

export function createMail(
  db,
  { ApiError, dataDir, publicUrl, audit, transport = smtpTransport, clock = Date.now },
) {
  const keyFile = join(dataDir, '.mail-key')
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
  const key = readFileSync(keyFile)
  if (key.length !== 32) throw new Error('邮件密钥长度错误')
  function seal(value, tag) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(tag))
    const buf = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), buf]).toString('base64')
  }
  function unpack(value, tag) {
    const b = Buffer.from(value, 'base64')
    const dec = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
    dec.setAuthTag(b.subarray(12, 28))
    dec.setAAD(Buffer.from(tag))
    return JSON.parse(Buffer.concat([dec.update(b.subarray(28)), dec.final()]).toString())
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_sender (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL, enabled INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS verify_email (user INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      address TEXT NOT NULL,digest BLOB NOT NULL,issued INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS reminders (user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      owner INTEGER NOT NULL,trip TEXT NOT NULL, zone TEXT NOT NULL, time TEXT NOT NULL, before_days INTEGER NOT NULL,
      daily INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(user,owner,trip), FOREIGN KEY(owner,trip) REFERENCES trips(owner,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS mail_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, actor INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, recipient TEXT NOT NULL, recipient_hash TEXT NOT NULL, content TEXT, created INTEGER NOT NULL,
      status TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, code TEXT, unique_key TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS mail_due ON mail_jobs(status,due);
    CREATE INDEX IF NOT EXISTS mail_user ON mail_jobs(actor,created);
    CREATE INDEX IF NOT EXISTS mail_target ON mail_jobs(recipient_hash,created);
  `)
  const digest = (s) => createHmac('sha256', key).update(s).digest()
  function sender() {
    const row = db.prepare('SELECT config,enabled FROM mail_sender WHERE id=1').get()
    if (row)
      try {
        return { ...unpack(row.config, 'sender'), enabled: !!row.enabled }
      } catch {
        return null
      }
    return null
  }
  const mailReady = () => !!sender()?.enabled
  function enqueue({ actor, to, subject, text, kind, inviteId, ref, unique = null }) {
    const now = clock()
    if (!mailReady()) throw new ApiError(503, '邮件服务尚未开启，请联系管理员')
    to = address(to)
    if (!to) throw new ApiError(400, '邮箱格式不正确')
    const hash = digest(to).toString('hex')
    if (kind !== 'reminder') {
      const limit = db
        .prepare(
          `SELECT count(*) total, sum(actor=?) own,sum(recipient_hash=?) target
        FROM mail_jobs WHERE created>? AND kind!='reminder'`,
        )
        .get(actor, hash, now - 60 * minute)
      if (limit.total >= 100 || limit.own >= 20 || limit.target >= 8)
        throw new ApiError(429, '邮件发送过于频繁，请稍后再试')
    }
    const result = db
      .prepare(
        `INSERT INTO mail_jobs(actor,kind,recipient,recipient_hash,content,created,status,due,unique_key)
      VALUES(?,?,?,?,?,?,'queued',?,?) ON CONFLICT(unique_key) DO NOTHING`,
      )
      .run(
        actor,
        kind,
        masked(to),
        hash,
        seal({ to, subject: clean(subject, 160), text, inviteId, ref }, kind),
        now,
        now,
        unique,
      )
    return result.changes ? Number(result.lastInsertRowid) : null
  }
  function history(actor = null) {
    return db
      .prepare(
        `SELECT id,kind,recipient,status,created,attempts,code FROM mail_jobs ${actor ? 'WHERE actor=?' : ''} ORDER BY id DESC LIMIT 15`,
      )
      .all(...(actor ? [actor] : []))
  }
  function canRead(user, owner, id) {
    return !!db
      .prepare(
        `SELECT 1 FROM trips t JOIN users u ON u.id=t.owner AND u.disabled=0
      WHERE t.owner=? AND t.id=? AND (t.owner=? OR EXISTS
      (SELECT 1 FROM trip_members m WHERE m.owner=t.owner AND m.trip_id=t.id AND m.member=?))`,
      )
      .get(owner, id, user, user)
  }
  function valid(job, p) {
    const user = db.prepare('SELECT email,disabled FROM users WHERE id=?').get(job.actor)
    if (!user || user.disabled) return false
    const now = clock()
    if (job.kind === 'invite')
      return !!db
        .prepare('SELECT 1 FROM trip_invites WHERE owner=? AND id=? AND expires>? AND email=?')
        .get(job.actor, p.inviteId, now, p.to)
    if (job.kind === 'verify')
      return !!db
        .prepare('SELECT 1 FROM verify_email WHERE user=? AND address=? AND issued=? AND issued>?')
        .get(job.actor, p.to, p.ref, now - 10 * minute)
    if (job.kind === 'reminder') {
      const { owner, trip, updated } = p.ref
      return (
        now - job.created < 2 * 60 * minute &&
        user.email === p.to &&
        canRead(job.actor, owner, trip) &&
        !!db
          .prepare('SELECT 1 FROM reminders WHERE user=? AND owner=? AND trip=? AND updated=?')
          .get(job.actor, owner, trip, updated)
      )
    }
    return false
  }
  let sending = false
  async function deliver() {
    const config = sender()
    if (sending || !config?.enabled) return
    sending = true
    try {
      // A crash in the delivery window leaves the result ambiguous. Do not automatically resend.
      db.prepare(
        "UPDATE mail_jobs SET status='failed',code='结果未知',content=NULL WHERE status='sending' AND due<?",
      ).run(clock() - 5 * minute)
      for (let i = 0; i < 8; i++) {
        const job = db
          .prepare("SELECT * FROM mail_jobs WHERE status='queued' AND due<=? ORDER BY due,id LIMIT 1")
          .get(clock())
        if (!job || !mailReady()) break
        const claimed = db
          .prepare(
            "UPDATE mail_jobs SET status='sending',attempts=attempts+1,due=? WHERE id=? AND status='queued'",
          )
          .run(clock(), job.id)
        if (!claimed.changes) continue
        let status = 'sent',
          reason = null
        try {
          const p = unpack(job.content, job.kind)
          if (!valid(job, p)) status = 'cancelled'
          else await send(config, p.to, p.subject, p.text)
        } catch (e) {
          const terminal = e.code === 'EAUTH' || e.responseCode >= 500 || job.attempts >= 2
          status = terminal ? 'failed' : 'queued'
          reason =
            e.code === 'EAUTH' ? '发信认证失败' : e.responseCode >= 500 ? '邮件被服务商拒绝' : '邮件连接异常'
        }
        db.prepare(
          "UPDATE mail_jobs SET status=?,code=?,due=?,content=CASE WHEN ?='queued' THEN content ELSE NULL END WHERE id=?",
        ).run(status, reason, clock() + (job.attempts ? 4 : 1) * minute, status, job.id)
      }
    } finally {
      sending = false
    }
  }
  async function send(config, to, subject, text) {
    const result = await transport(config).sendMail({
      from: { name: '漫途旅行', address: config.email },
      to: { name: '', address: to },
      subject,
      text,
      headers: { 'Auto-Submitted': 'auto-generated' },
    })
    if (result.rejected?.length) throw new Error('mail rejected')
  }
  function schedule() {
    const now = clock()
    db.prepare("DELETE FROM mail_jobs WHERE created<? AND status NOT IN ('sending','queued')").run(
      now - 30 * day,
    )
    db.prepare('DELETE FROM verify_email WHERE issued<?').run(now - 10 * minute)
    db.exec(
      `DELETE FROM reminders WHERE user<>owner AND NOT EXISTS (SELECT 1 FROM trip_members m WHERE m.owner=reminders.owner AND m.trip_id=reminders.trip AND m.member=reminders.user)`,
    )
    if (!mailReady()) return
    const rows = db
      .prepare(
        `SELECT r.*,u.email,t.json FROM reminders r JOIN users u ON u.id=r.user
      JOIN trips t ON t.id=r.trip AND t.owner=r.owner WHERE u.disabled=0 AND u.email IS NOT NULL`,
      )
      .all()
    for (const r of rows) {
      try {
        if (!canRead(r.user, r.owner, r.trip)) continue
        const { date, time } = localClock(now, r.zone)
        const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
        const elapsed = mins(time) - mins(r.time)
        if (elapsed < 0 || elapsed >= 90) continue
        const plan = JSON.parse(r.json)
        if (
          !Array.isArray(plan?.days) ||
          !Array.isArray(plan.checklist ?? []) ||
          !plan.days.every((d) => Array.isArray(d?.stops) && d.stops.every((s) => typeof s?.name === 'string'))
        )
          continue
        const index = (Date.parse(date) - Date.parse(plan.start)) / day
        const before = r.before_days > 0 && index === -r.before_days
        if (!before && !(r.daily && Number.isInteger(index) && index >= 0 && index < plan.days.length)) continue
        const unique = JSON.stringify([r.user, r.owner, r.trip, date])
        if (db.prepare('SELECT 1 FROM mail_jobs WHERE unique_key=?').get(unique)) continue
        const title = clean(plan.title, 60)
        const subject = before
          ? '还有 ' + r.before_days + ' 天出发 · ' + title
          : '今日行程 · ' + title + ' 第 ' + (index + 1) + ' 天'
        const stops = plan.days[before ? 0 : index]?.stops || []
        const lines = stops
          .slice(0, 30)
          .map((s, i) => i + 1 + '. ' + [clean(s.start, 5), clean(s.name, 70)].filter(Boolean).join('  '))
        const left = plan.checklist?.filter((c) => !c.done).length
        const id = r.owner === r.user ? r.trip : 'shared_' + r.owner + '_' + r.trip
        const text = [
          subject,
          '',
          before ? '出发日期 ' + plan.start + '，共 ' + plan.days.length + ' 天' : '当地日期 ' + date,
          before ? '第一天的安排' : '今天的安排',
          ...lines,
          left ? '清单中还有 ' + left + ' 项待准备。' : '',
          '',
          '打开行程或调整提醒',
          publicUrl + '/#trip=' + encodeURIComponent(id),
          '',
          '你在漫途中开启了这项提醒，可在铃铛菜单关闭。',
        ].join('\n')
        enqueue({
          actor: r.user,
          to: r.email,
          subject,
          text,
          kind: 'reminder',
          unique,
          ref: { owner: r.owner, trip: r.trip, updated: r.updated },
        })
      } catch {
        console.error('跳过无效提醒', r.user)
      }
    }
  }

  let lastCheck = 0,
    testing = false
  function tick() {
    try {
      if (clock() - lastCheck >= minute) {
        schedule()
        lastCheck = clock()
      }
    } catch {
      console.error('邮件任务检查失败')
    }
    void deliver().catch(() => console.error('邮件队列处理失败'))
  }
  const bad = (s) => {
    throw new ApiError(400, s)
  }
  async function handle({ method, path, user, body = {} }) {
    const route = method + ' ' + path
    if (path.startsWith('/api/admin/mail')) {
      if (!user.admin) throw new ApiError(403, '仅管理员可以管理邮件服务')
      const config = sender()
      if (route === 'GET /api/admin/mail')
        return { ready: !!config?.enabled, provider: config?.provider, email: config?.email, jobs: history() }
      if (route === 'POST /api/admin/mail/disable') {
        db.exec(
          "UPDATE mail_sender SET enabled=0; UPDATE mail_jobs SET status='cancelled',content=NULL WHERE status='queued'",
        )
        audit(user.id, 'mail-settings')
        return { ok: true }
      }
      if (!['POST /api/admin/mail', 'POST /api/admin/mail/test'].includes(route))
        throw new ApiError(404, '找不到接口')
      if (testing) throw new ApiError(429, '正在验证发信邮箱')
      const isTest = path.endsWith('/test')
      const account = isTest
        ? config
        : { provider: String(body.provider), email: address(body.email), pass: body.pass }
      if (
        !account ||
        !Object.hasOwn(providers, account.provider) ||
        !account.email ||
        typeof account.pass !== 'string' ||
        !account.pass ||
        account.pass.length > 512
      )
        bad('请填写支持的发信邮箱及 SMTP 授权码')
      if (
        isTest &&
        (!account.enabled ||
          db.prepare("SELECT id FROM mail_jobs WHERE kind='test' AND created>?").get(clock() - minute))
      )
        bad('请确认邮件服务已开启，测试邮件每分钟最多发送一次')
      testing = true
      try {
        if (isTest) {
          await send(
            account,
            account.email,
            '漫途 · 发信测试成功',
            '这是一封由管理员发起的测试邮件。\n\n漫途已接通发信邮箱，可用于行程邀请、邮箱验证和旅行提醒。\n' +
              publicUrl +
              '/\n\n无需回复。',
          )
          db.prepare(
            "INSERT INTO mail_jobs(actor,kind,recipient,recipient_hash,created,status,due,attempts) VALUES(?,'test',?,?,?,'sent',?,1)",
          ).run(user.id, masked(account.email), digest(account.email).toString('hex'), clock(), clock())
        } else {
          await transport(account).verify()
          db.prepare('INSERT OR REPLACE INTO mail_sender VALUES(1,?,1,?)').run(seal(account, 'sender'), clock())
          // Authentication to this provider proves control of the supplied sender mailbox.
          if (body.bindToSelf === true && !user.email) {
            db.prepare('UPDATE OR IGNORE users SET email=? WHERE id=? AND email IS NULL').run(
              account.email,
              user.id,
            )
          }
        }
        audit(user.id, isTest ? 'mail-test' : 'mail-settings')
        return { ok: true }
      } catch (e) {
        throw new ApiError(
          502,
          e.code === 'EAUTH'
            ? '邮箱认证失败，请检查 SMTP 授权码与服务开关'
            : e.responseCode >= 500
              ? '邮件服务商拒绝请求，请检查发信限制'
              : '连接邮件服务器失败，请稍后重试',
        )
      } finally {
        testing = false
      }
    }
    if (route === 'POST /api/email/request') {
      const email = address(body.email)
      if (!email) bad('请输入有效的邮箱地址')
      const now = clock()
      if (db.prepare('SELECT user FROM verify_email WHERE user=? AND issued>?').get(user.id, now - minute))
        throw new ApiError(429, '请稍候一分钟再发送验证码')
      const code = String(randomInt(100000, 1000000))
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT OR REPLACE INTO verify_email VALUES (?,?,?,?,0)').run(
          user.id,
          email,
          digest(user.id + ':' + email + ':' + code),
          now,
        )
        enqueue({
          actor: user.id,
          to: email,
          subject: '漫途 · 验证你的邮箱',
          text: '你的漫途邮箱验证码为 ' + code + '，10 分钟内有效。请勿转发。\n如非本人操作，请忽略本邮件。',
          kind: 'verify',
          ref: now,
        })
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      return { ok: true }
    }
    if (route === 'POST /api/email/verify') {
      const row = db.prepare('SELECT * FROM verify_email WHERE user=?').get(user.id)
      if (!row || row.issued < clock() - 10 * minute || row.attempts >= 5) bad('验证码已失效，请重新获取')
      db.prepare('UPDATE verify_email SET attempts=attempts+1 WHERE user=?').run(user.id)
      if (
        row.address !== address(body.email) ||
        !timingSafeEqual(row.digest, digest(user.id + ':' + row.address + ':' + body.code))
      )
        bad('验证码不正确')
      const result = db.prepare('UPDATE OR IGNORE users SET email=? WHERE id=?').run(row.address, user.id)
      if (!result.changes) throw new ApiError(409, '该邮箱已绑定其他账号')
      db.prepare('DELETE FROM verify_email WHERE user=?').run(user.id)
      return { ok: true }
    }
    if (route === 'GET /api/reminders') {
      return {
        ready: mailReady(),
        email: user.email,
        items: db
          .prepare('SELECT * FROM reminders WHERE user=?')
          .all(user.id)
          .map((r) => ({
            tripId: r.user === r.owner ? r.trip : 'shared_' + r.owner + '_' + r.trip,
            time: r.time,
            before: r.before_days,
            daily: !!r.daily,
            zone: r.zone,
          })),
        jobs: history(user.id),
      }
    }
    if (route === 'POST /api/reminders') {
      const id = String(body.tripId)
      const shared = id.match(/^shared_(\d+)_(.+)$/)
      const owner = shared ? Number(shared[1]) : user.id
      const trip = shared ? shared[2] : id
      if (!canRead(user.id, owner, trip)) throw new ApiError(403, '无法访问该行程')
      const { before, daily, time, zone } = body
      if (before === 0 && daily === false) {
        db.prepare('DELETE FROM reminders WHERE user=? AND owner=? AND trip=?').run(user.id, owner, trip)
        return { ok: true }
      }
      if (!mailReady() || !user.email) bad('请先验证邮箱并开启发信服务')
      if (
        ![0, 1, 3, 7].includes(before) ||
        typeof daily !== 'boolean' ||
        typeof time !== 'string' ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        typeof zone !== 'string' ||
        zone.length > 80
      )
        bad('请核对提醒日期和时间')
      try {
        localClock(clock(), zone)
      } catch {
        bad('请选择有效时区')
      }
      db.prepare('INSERT OR REPLACE INTO reminders VALUES (?,?,?,?,?,?,?,?)').run(
        user.id,
        owner,
        trip,
        zone,
        time,
        before,
        Number(daily),
        clock(),
      )
      return { ok: true }
    }
    throw new ApiError(404, '找不到接口')
  }
  return { handle, mailReady, enqueue, tick, deliver, schedule }
}
