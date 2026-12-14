import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createAISettings } from './ai-settings.mjs'
import { createAdmin } from './admin.mjs'
import { createSharing } from './sharing.mjs'
import { createMail } from './mail.mjs'
import { handleSearch } from './search.mjs'
import { AgentError, createAgent } from './agent.mjs'
import { ImageError } from './images.mjs'
import { createDrive } from './drive.mjs'
import { createConversations } from './conversations.mjs'

const scryptAsync = promisify(scrypt)
const sessionSeconds = 30 * 86400
const digest = (token) => createHash('sha256').update(token).digest('hex')
const mapOrigins = 'https://tiles.openfreemap.org https://tile.openstreetmap.org'
const csp = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
  "img-src 'self' data: blob: " + mapOrigins,
  "connect-src 'self' blob: " + mapOrigins,
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "script-src 'self' 'wasm-unsafe-eval'",
].join('; ')

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readJson(req, limit = 8192) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, '请使用 JSON 格式')
  }
  const chunks = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) throw new ApiError(413, '提交的数据过大')
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new ApiError(400, 'JSON 格式错误')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, '请求格式错误')
  return body
}

function validatePassword(password) {
  if (
    typeof password !== 'string' ||
    !password.isWellFormed() ||
    !password.trim() ||
    [...password].length < 8 ||
    [...password].length > 128
  ) {
    throw new ApiError(400, '密码需为 8 至 128 个字符')
  }
}

async function derive(password, salt) {
  return scryptAsync(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 })
}

async function verify(password, account) {
  // Use the same amount of work for an unknown account.
  const hash = await derive(password, account?.salt ?? Buffer.alloc(16))
  if (!account || !timingSafeEqual(hash, account.hash)) throw new ApiError(401, '用户名或密码错误')
}

function openDatabase(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dataDir, 'roam.sqlite'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      salt BLOB NOT NULL, hash BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
    CREATE TABLE IF NOT EXISTS trips (
      owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL, updated INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(owner, id)
    );
  `)
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(users)')
      .all()
      .map((v) => v.name),
  )
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!columns.has('admin')) db.exec('ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('disabled')) db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT COLLATE NOCASE')
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email) WHERE email IS NOT NULL')
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return db
}

function authLimiter() {
  const clients = new Map()
  let busy = 0
  return async function limit(ip, callback) {
    const now = Date.now()
    if (clients.size >= 1024) {
      for (const [key, value] of clients) if (value.until <= now) clients.delete(key)
    }
    const previous = clients.get(ip)
    const entry = previous?.until > now ? previous : { count: 0, until: now + 600_000 }
    if (++entry.count > 30 || busy >= 4 || (!previous && clients.size >= 4096)) {
      throw new ApiError(429, '尝试次数过多，请稍后再试')
    }
    clients.set(ip, entry)
    busy++
    try {
      await callback()
    } finally {
      busy--
    }
  }
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.geojson': 'application/geo+json',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
}

async function serveStatic(req, res, pathname, dist) {
  const missing = new ApiError(404, '找不到页面')
  if (!['GET', 'HEAD'].includes(req.method)) throw missing
  let path
  try {
    path = decodeURIComponent(pathname)
  } catch {
    throw missing
  }
  if (path.includes('\0') || path.includes('\\') || path.split('/').some((p) => p.startsWith('.')))
    throw missing
  dist = await realpath(dist).catch(() => {
    throw missing
  })
  const target = path === '/' ? 'index.html' : path
  let file
  try {
    file = await realpath(join(dist, target))
  } catch {
    if (extname(target) || !req.headers.accept?.includes('text/html')) throw missing
    file = await realpath(join(dist, 'index.html')).catch(() => {
      throw missing
    })
  }
  if (!file.startsWith(dist + sep)) throw missing
  const info = await stat(file)
  if (!info.isFile()) throw missing
  const vector = path.endsWith('.pbf')
  const gzip = vector && req.headers['accept-encoding']?.includes('gzip')
  res.writeHead(200, {
    'Content-Type': mime[extname(file)] || 'application/octet-stream',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': info.size }),
    ...(vector ? { Vary: 'Accept-Encoding' } : {}),
    'Cache-Control': vector
      ? 'public, max-age=604800'
      : path.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : path.startsWith('/photos/')
          ? 'public, max-age=86400'
          : 'no-cache',
  })
  if (req.method === 'HEAD') return res.end()
  if (gzip) await pipeline(createReadStream(file), createGzip({ level: 3 }), res)
  else await pipeline(createReadStream(file), res)
}

export function createRoamServer({
  dataDir = process.env.DATA_DIR || join(import.meta.dirname, 'data'),
  distDir = join(import.meta.dirname, 'dist'),
  trustProxy = process.env.TRUST_PROXY === '1',
  secureCookie = process.env.SECURE_COOKIE === '1',
  inviteCode = process.env.INVITE_CODE || '',
  agent = createAgent(),
  aiEnv = process.env,
  publicUrl = process.env.PUBLIC_URL || 'http://127.0.0.1:3000',
  transport,
  mailWorker = true,
  driveWorker = true,
  driveOptions = {},
} = {}) {
  const db = openDatabase(resolve(dataDir))
  const admin = createAdmin(db, { ApiError })
  const mail = createMail(db, { ApiError, dataDir: resolve(dataDir), publicUrl, transport, audit: admin.audit })
  const aiSettings = createAISettings(db, { dataDir: resolve(dataDir), ApiError, env: aiEnv })
  const sharing = createSharing(db, { ApiError, enqueue: mail.enqueue, mailReady: mail.mailReady, publicUrl })
  const conversations = createConversations(db, { ApiError, sharing })
  const drive = createDrive(db, { ApiError, dataDir: resolve(dataDir), publicUrl, ...driveOptions })
  const runBackup = () => drive.tick().catch(() => console.error('Google Drive backup worker failed'))
  const driveTimer = driveWorker ? setInterval(runBackup, 60000).unref() : null
  const timer = mailWorker ? setInterval(mail.tick, 10000).unref() : null
  const dist = resolve(distDir)
  const limit = authLimiter()

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    res.setHeader('Content-Security-Policy', csp)
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    if (!path.startsWith('/api/')) return serveStatic(req, res, path, dist)

    res.setHeader('Cache-Control', 'no-store')
    const route = req.method + ' ' + path
    const secure =
      secureCookie || !!req.socket.encrypted || (trustProxy && req.headers['x-forwarded-proto'] === 'https')
    const ip = (trustProxy && req.headers['x-real-ip']) || req.socket.remoteAddress
    const { origin, host } = req.headers
    const site = req.headers['sec-fetch-site']
    if (req.method !== 'GET') {
      const expected = (secure ? 'https://' : 'http://') + host
      if ((origin && origin !== expected) || (site && site !== 'same-origin' && site !== 'none')) {
        throw new ApiError(403, '请求来源不符合要求')
      }
    }
    if (route === 'GET /api/health') return json(res, { ok: true })
    if (route === 'GET /api/search') return handleSearch(req, res, url, ip)

    const cookie = secure ? '__Host-roam' : 'roam_session'
    const token = req.headers.cookie
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(cookie + '='))
      ?.slice(cookie.length + 1)
    const sid = token && digest(token)
    const profile = (row) =>
      row ? { id: row.id, username: row.username, admin: !!row.admin, email: row.email } : null
    const user = profile(
      sid &&
        db
          .prepare(
            `SELECT u.id, u.username, u.email, u.admin FROM sessions s JOIN users u ON s.owner=u.id
      WHERE u.disabled=0 AND s.digest=? AND s.expires>?`,
          )
          .get(sid, Date.now()),
    )
    function setCookie(value, lifetime) {
      res.setHeader(
        'Set-Cookie',
        cookie +
          '=' +
          value +
          '; Max-Age=' +
          lifetime +
          '; Path=/; SameSite=Lax; HttpOnly' +
          (secure ? '; Secure' : ''),
      )
    }
    function signIn(id, username, tripId) {
      const account = db.prepare('SELECT id,username,email,admin FROM users WHERE id=? AND disabled=0').get(id)
      if (!account) throw new ApiError(403, '账号已停用，请联系管理员')
      const value = randomBytes(32).toString('base64url')
      if (sid) db.prepare('DELETE FROM sessions WHERE digest=?').run(sid)
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now())
      db.prepare('INSERT INTO sessions (digest,owner,expires) VALUES (?,?,?)').run(
        digest(value),
        id,
        Date.now() + sessionSeconds * 1000,
      )
      setCookie(value, sessionSeconds)
      json(res, { user: profile(account), tripId })
    }

    if (route === 'GET /api/session')
      return json(res, { user: user || null, inviteRequired: !!inviteCode, mailReady: mail.mailReady() })
    // Another tab may have switched the session since this page loaded.
    const expectedUser = req.headers['x-roam-user']
    if (expectedUser !== undefined && String(user?.id) !== expectedUser) {
      throw new ApiError(409, '登录账号已变更，请刷新页面')
    }
    if (route === 'POST /api/invitations/preview')
      return json(res, sharing.handle({ method: req.method, path, body: await readJson(req) }))
    if (route === 'POST /api/logout') {
      if (sid) db.prepare('DELETE FROM sessions WHERE digest=?').run(sid)
      setCookie('', 0)
      return json(res, { ok: true })
    }
    if (route === 'POST /api/register' || route === 'POST /api/login') {
      const body = await readJson(req)
      const username = typeof body.username === 'string' ? body.username.trim().normalize('NFKC') : ''
      if (!/^[\p{L}\p{N}_.+@-]{2,64}$/u.test(username)) {
        throw new ApiError(400, '用户名需为 2 至 64 个字符，可包含文字、数字和 _ . + @ -')
      }
      const key = username.toLowerCase()
      validatePassword(body.password)
      return limit(ip, async () => {
        if (path === '/api/register') {
          const email = body.inviteToken ? sharing.registrationEmail(body.inviteToken) : null
          if (
            !email &&
            inviteCode &&
            (typeof body.inviteCode !== 'string' ||
              !timingSafeEqual(Buffer.from(digest(body.inviteCode.trim())), Buffer.from(digest(inviteCode))))
          ) {
            throw new ApiError(403, '邀请码不正确')
          }
          const salt = randomBytes(16)
          const hash = await derive(body.password, salt)
          let id, tripId
          db.exec('BEGIN IMMEDIATE')
          try {
            if (email && db.prepare('SELECT 1 FROM users WHERE email=?').get(email))
              throw new ApiError(409, '邮箱已有账号，请先登录后接受邀请')
            const result = db
              .prepare(
                `INSERT INTO users (username,name_key,salt,hash,email)
                VALUES (?,?,?,?,?) ON CONFLICT(name_key) DO NOTHING`,
              )
              .run(username, key, salt, hash, email)
            if (!result.changes) throw new ApiError(409, '用户名已被使用')
            id = result.lastInsertRowid
            if (email) tripId = sharing.accept({ id }, body.inviteToken).tripId
            db.exec('COMMIT')
          } catch (e) {
            db.exec('ROLLBACK')
            throw e
          }
          return signIn(id, username, tripId)
        }
        const account = db.prepare('SELECT * FROM users WHERE name_key=?').get(key)
        await verify(body.password, account)
        // Do not grant a session if a password change completed during verification.
        if (!db.prepare('SELECT 1 FROM users WHERE id=? AND hash=?').get(account.id, account.hash)) {
          throw new ApiError(401, '请使用新密码登录')
        }
        signIn(account.id, account.username)
      })
    }

    if (route === 'GET /api/drive/callback') {
      const result = user && (await drive.handle({ method: 'GET', path, user, url, sid }))
      res.writeHead(303, {
        'Referrer-Policy': 'no-referrer',
        Location: result?.ok ? '/#drive=connected' : '/#drive=error',
      })
      res.end()
      if (result?.ok && driveWorker) void runBackup()
      return
    }
    if (!user) throw new ApiError(401, '请先登录')
    const cover = req.method === 'GET' && path.match(/^\/api\/covers\/(upload_[a-f0-9-]{36})$/)
    if (cover) {
      const bytes = sharing.readCover(user, cover[1])
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': bytes.byteLength,
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      return res.end(bytes)
    }
    if (route === 'GET /api/sync') {
      const { etag, data } = sharing.sync(user, req.headers['if-none-match'])
      res.setHeader('ETag', etag)
      if (!data) {
        res.writeHead(304)
        return res.end()
      }
      return json(res, data)
    }
    if (route === 'GET /api/ai-settings') return json(res, aiSettings.read(user.id))
    if (route === 'POST /api/ai-settings' || route === 'POST /api/ai-settings/remove') {
      const params = await readJson(req)
      return json(res, aiSettings.update(user.id, params, path.endsWith('/remove')))
    }
    if (route === 'GET /api/quota') {
      const quota = admin.handle({ method: req.method, path, user })
      return json(res, {
        ...quota,
        personal: aiSettings.read(user.id).mode === 'personal',
        disabled: admin.disabled(user.id),
      })
    }
    if (route === 'POST /api/agent') {
      // Space for four 1 MiB JPEGs in base64. Keep the existing text limit.
      const body = await readJson(req, 6 * 1024 * 1024)
      const { images, ...text } = body
      if (Buffer.byteLength(JSON.stringify(text)) > 256 * 1024)
        throw new ApiError(413, '行程和对话内容过长，请精简后重试')
      const cancel = new AbortController()
      res.once('close', () => cancel.abort())
      const chosen = aiSettings.select(user.id, body.revision)
      if (chosen.personal && admin.disabled(user.id)) throw new ApiError(403, 'AI 功能已关闭，请联系管理员')
      const turn =
        body.kind === 'chat' && body.conversationId !== undefined ? conversations.begin(user, body) : null
      if (turn) body.history = turn.history
      if (body.kind === 'chat' && aiEnv.MANTU_CODEX_BIN && chosen.protocol !== 'chat') {
        if (!turn) throw new ApiError(400, '请在当前旅行中创建对话')
        try {
          const { trip } = sharing.handle({ method: 'GET', path: '/api/trips/' + body.trip.id, user })
          if (trip.version !== turn.tripVersion) throw new ApiError(409, '行程已更新，请同步后再试')
          body.trip = trip
        } catch (err) {
          if (
            !(err instanceof ApiError) ||
            err.status !== 404 ||
            turn.tripVersion ||
            body.trip.id !== 'kyoto-sample'
          )
            throw err
          body.trip = { ...body.trip, role: 'owner', checklist: [] }
        }
        delete body.pendingPreview
        if (body.trip.role !== 'viewer' && turn.pendingPreview) body.pendingPreview = turn.pendingPreview
      }
      const streaming = body.kind === 'chat' && req.headers.accept?.includes('application/x-ndjson')
      const event = (value) => {
        if (res.destroyed || res.writableEnded) return
        if (!res.headersSent)
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
          })
        res.write(JSON.stringify(value) + '\n')
      }
      let lastProgress = ''
      const progress = (message) => {
        if (streaming && message !== lastProgress) event({ type: 'progress', message })
        lastProgress = message
      }
      const finalize = chosen.personal ? () => {} : admin.reserve(user.id, body.kind)
      let success = false
      try {
        const result = await agent(user.id, body, cancel.signal, chosen, progress)
        if (cancel.signal.aborted) return
        const data = turn ? { ...result, conversation: conversations.finish(user, turn, result) } : result
        success = true
        if (!streaming) return json(res, data)
        event({ type: 'result', data })
        return res.end()
      } catch (error) {
        if (!res.headersSent) throw error
        const known = error instanceof ApiError || error instanceof AgentError || error instanceof ImageError
        event({ type: 'error', error: known ? error.message : '未能完成这次对话，请稍后重试' })
        return res.end()
      } finally {
        finalize(success)
      }
    }
    if (route === 'POST /api/password') {
      const { currentPassword, newPassword } = await readJson(req)
      validatePassword(currentPassword)
      validatePassword(newPassword)
      return limit(ip, async () => {
        const account = db.prepare('SELECT salt,hash FROM users WHERE id=?').get(user.id)
        await verify(currentPassword, account)
        const salt = randomBytes(16)
        const hash = await derive(newPassword, salt)
        const result = db
          .prepare('UPDATE users SET salt=?, hash=? WHERE id=? AND hash=?')
          .run(salt, hash, user.id, account.hash)
        if (!result.changes) throw new ApiError(409, '密码已修改，请重新登录')
        db.prepare('DELETE FROM sessions WHERE owner=?').run(user.id)
        signIn(user.id, user.username)
      })
    }
    const method = req.method
    const body = ['POST', 'PUT', 'PATCH'].includes(method)
      ? await readJson(req, method === 'PUT' || route === 'POST /api/backups/restore' ? 1536 * 1024 : 8192)
      : {}
    const context = { method, path, user, body }
    if (path === '/api/drive' || path.startsWith('/api/drive/')) {
      const result = await drive.handle({ ...context, url, sid })
      if (result === undefined) throw new ApiError(404, '未找到备份操作')
      json(res, result)
      if (route === 'POST /api/drive/backup' && driveWorker) void runBackup()
      return
    }
    if (path === '/api/conversations' || path.startsWith('/api/conversations/')) {
      const result = conversations.handle({ ...context, url })
      if (result !== undefined) return json(res, result)
      throw new ApiError(404, '未找到对话')
    }
    if (/^\/api\/(admin\/mail|reminders|email)(?:\/|$)/.test(path)) {
      const result = await mail.handle(context)
      return json(res, result)
    }
    const value = admin.handle(context) ?? sharing.handle(context)
    if (value !== undefined) return json(res, value)
    throw new ApiError(404, '找不到接口')
  }

  const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return res.destroy()
      req.resume()
      if (error instanceof ApiError || error instanceof AgentError || error instanceof ImageError)
        return json(res, { error: error.message }, error.status)
      console.error('Request failed', error)
      json(res, { error: '服务器暂时无法处理请求' }, 500)
    })
  })
  server.once('close', () => {
    clearInterval(timer)
    clearInterval(driveTimer)
    drive.close()
    db.close()
  })
  return server
}

if (import.meta.main) {
  process.umask(0o077)
  const server = createRoamServer()
  const host = process.env.HOST || '127.0.0.1'
  server.listen(Number(process.env.PORT || 3000), host, () => {
    console.log('Roam listening on ' + host + ':' + server.address().port)
  })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close())
}
