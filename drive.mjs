import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { uploadBackups } from './drive-upload.mjs'

const scope = 'https://www.googleapis.com/auth/drive.file'
const minute = 60_000
const hash = (value) => createHash('sha256').update(value).digest('base64url')
const tokenOK = (s) => typeof s === 'string' && /^[!-~]{1,8192}$/.test(s)
const requestId = () => randomBytes(32).toString('base64url')

export function createDrive(
  db,
  {
    ApiError,
    dataDir,
    publicUrl,
    env = process.env,
    request = fetch,
    clock = Date.now,
    upload = uploadBackups,
  },
) {
  const fail = (status, text) => {
    throw new ApiError(status, text)
  }
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const origin = URL.parse(publicUrl)
  const validOrigin =
    origin &&
    !origin.username &&
    !origin.password &&
    (origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))
  const redirectUrl = validOrigin ? new URL('/api/drive/callback', origin.origin).href : ''
  const originError = validOrigin ? '' : '请管理员将 PUBLIC_URL 设为不含账号和密码的 HTTPS 站点地址'
  const managedByEnv = !!(env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_SECRET)
  const key = hkdfSync('sha256', readFileSync(join(dataDir, '.mail-key')), '', 'mantu:google-drive:v1', 32)
  const active = new Map()
  let busy = false,
    stopped = false

  // One row per user. Changes bump a generation even during an upload, so an
  // acknowledgement never consumes a newer edit. Remote copies are not deleted.
  db.exec(`
    CREATE TABLE IF NOT EXISTS drive_client(id INTEGER PRIMARY KEY CHECK(id=1), sealed BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS drive_oauth(
      owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      digest TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS drive_links(
      owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      client TEXT NOT NULL, binding TEXT NOT NULL, secret BLOB, folder TEXT, last_success INTEGER,
      revision INTEGER NOT NULL DEFAULT 1, synced INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT ''
    );
    CREATE TRIGGER IF NOT EXISTS drive_trip_created AFTER INSERT ON trips BEGIN
      UPDATE drive_links SET revision=revision+1 WHERE owner=NEW.owner;
    END;
    CREATE TRIGGER IF NOT EXISTS drive_trip_updated AFTER UPDATE OF json ON trips WHEN OLD.json<>NEW.json BEGIN
      UPDATE drive_links SET revision=revision+1 WHERE owner=NEW.owner;
    END;
    CREATE TRIGGER IF NOT EXISTS drive_trip_deleted AFTER DELETE ON trips BEGIN
      UPDATE drive_links SET revision=revision+1 WHERE owner=OLD.owner;
    END;
  `)
  function seal(value, tag) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(tag))
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), data])
  }
  function open(data, tag) {
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    cipher.setAAD(Buffer.from(tag))
    cipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'))
  }
  function config() {
    if (managedByEnv)
      return env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : null
    const row = get('SELECT sealed FROM drive_client WHERE id=1')
    try {
      return row && open(row.sealed, 'client')
    } catch {
      return null
    }
  }
  function configure(admin, { clientId, clientSecret }) {
    if (!admin) fail(403, '只有管理员可配置 Google Drive')
    if (managedByEnv) fail(409, '请在服务器环境变量中更新 Google OAuth 配置')
    if (
      typeof clientId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(clientId) ||
      typeof clientSecret !== 'string' ||
      !/^[!-~]{8,512}$/.test(clientSecret)
    )
      fail(400, '请检查 Google 网页应用的客户端 ID 和密钥')
    if (get('SELECT 1 FROM drive_links WHERE secret IS NOT NULL AND client<>? LIMIT 1', hash(clientId)))
      fail(409, '有账号正在使用原客户端，请使用原客户端 ID 更新密钥')
    run(
      'INSERT INTO drive_client(id,sealed) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET sealed=excluded.sealed',
      seal({ clientId, clientSecret }, 'client'),
    )
    run('DELETE FROM drive_oauth')
  }
  function status(owner) {
    const client = config()
    const row = get('SELECT * FROM drive_links WHERE owner=?', owner)
    const mismatch = !!row?.secret && (!client || row.client !== hash(client.clientId))
    const connected = !!row?.secret && !mismatch
    return {
      configured: !!client && !!redirectUrl,
      managedByEnv,
      connected,
      redirectUrl,
      pending: connected && !!redirectUrl && row.revision > row.synced,
      lastSuccess: row?.last_success ?? null,
      error: originError || (mismatch ? '站点配置已变更，请重新连接 Google Drive' : row?.error || ''),
      ...(connected && row.folder && { folderUrl: 'https://drive.google.com/drive/folders/' + row.folder }),
    }
  }

  // Only a digest is stored. The PKCE verifier requires the server key, original
  // browser session, user, client and nonce. A newer request supersedes the old one.
  const fingerprint = (owner, sid, client, state) => hash(JSON.stringify([owner, sid, client.clientId, state]))
  const verifier = (digest) =>
    createHmac('sha256', key)
      .update('pkce:' + digest)
      .digest('base64url')
  function authorize(owner, sid) {
    if (!sid) fail(401, '请重新登录')
    if (originError) fail(409, originError)
    const client = config()
    if (!client) fail(409, '请先由管理员配置 Google Drive')
    const state = requestId()
    const digest = fingerprint(owner, sid, client, state)
    run(
      'INSERT OR REPLACE INTO drive_oauth(owner,digest,expires) VALUES(?,?,?)',
      owner,
      digest,
      clock() + 10 * minute,
    )
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUrl,
      response_type: 'code',
      scope,
      access_type: 'offline',
      prompt: 'consent select_account',
      state,
      code_challenge: hash(verifier(digest)),
      code_challenge_method: 'S256',
    })
    return { url: url.href }
  }
  async function exchange(client, fields, signal) {
    const response = await request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        ...fields,
      }).toString(),
    })
    const data = await response.json()
    if (
      !response.ok ||
      !tokenOK(data.access_token) ||
      (data.scope && !data.scope.split(/\s+/).includes(scope))
    ) {
      const error = new Error('Google OAuth')
      error.expired = data?.error === 'invalid_grant'
      throw error
    }
    return data
  }
  async function callback(owner, sid, url) {
    const client = config(),
      state = url.searchParams.get('state')
    if (!redirectUrl || !client || !sid || !state || !/^[a-zA-Z0-9_-]{43}$/.test(state)) return { ok: false }
    const digest = fingerprint(owner, sid, client, state)
    if (
      !run(
        'UPDATE drive_oauth SET used=1 WHERE owner=? AND digest=? AND expires>? AND used=0',
        owner,
        digest,
        clock(),
      ).changes
    )
      return { ok: false }
    try {
      const code = url.searchParams.get('code')
      if (url.searchParams.has('error') || !tokenOK(code)) return { ok: false }
      const auth = await exchange(
        client,
        { grant_type: 'authorization_code', code, redirect_uri: redirectUrl, code_verifier: verifier(digest) },
        AbortSignal.timeout(15000),
      )
      if (stopped || !tokenOK(auth.refresh_token)) return { ok: false }
      // The token exchange may outlive the browser session. Check it again
      // atomically with the write, along with account and consent validity.
      const binding = requestId(),
        clientHash = hash(client.clientId),
        now = clock()
      const saved = run(
        `INSERT OR REPLACE INTO drive_links(owner,client,binding,secret)
         SELECT o.owner,?,?,? FROM drive_oauth o
         JOIN users u ON u.id=o.owner JOIN sessions s ON s.owner=o.owner
         WHERE o.owner=? AND o.digest=? AND o.used=1 AND o.expires>? AND u.disabled=0
           AND s.digest=? AND s.expires>?`,
        clientHash,
        binding,
        seal(auth.refresh_token, JSON.stringify([owner, clientHash, binding])),
        owner,
        digest,
        now,
        sid,
        now,
      )
      if (!saved.changes) return { ok: false }
      active.get(owner)?.abort()
      return { ok: true }
    } catch {
      return { ok: false }
    } finally {
      if (!stopped) run('DELETE FROM drive_oauth WHERE owner=? AND digest=?', owner, digest)
    }
  }
  function disconnect(owner) {
    active.get(owner)?.abort()
    run('DELETE FROM drive_oauth WHERE owner=?', owner)
    run('DELETE FROM drive_links WHERE owner=?', owner)
  }
  async function backup(row, client) {
    const { owner, binding } = row
    const abort = new AbortController()
    active.set(owner, abort)
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * minute)])
    // A batch can span several trips. Stop before the next network request
    // if the account was suspended or its Drive binding has changed.
    function checkBinding() {
      signal.throwIfAborted()
      if (
        !get(
          `SELECT 1 FROM drive_links d JOIN users u ON u.id=d.owner
         WHERE d.owner=? AND d.binding=? AND d.secret IS NOT NULL AND u.disabled=0`,
          owner,
          binding,
        )
      ) {
        abort.abort()
        signal.throwIfAborted()
      }
    }
    try {
      const tag = JSON.stringify([owner, row.client, binding])
      const refresh = open(row.secret, tag)
      const auth = await exchange(
        client,
        { grant_type: 'refresh_token', refresh_token: refresh },
        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      )
      checkBinding()
      if (tokenOK(auth.refresh_token) && refresh !== auth.refresh_token)
        run(
          'UPDATE drive_links SET secret=? WHERE owner=? AND binding=?',
          seal(auth.refresh_token, tag),
          owner,
          binding,
        )
      const { folderId } = await upload(db, {
        userId: owner,
        namespace: createHmac('sha256', key)
          .update('drive-folder:' + owner)
          .digest('hex'),
        accessToken: auth.access_token,
        folderId: row.folder,
        signal,
        request: (url, init) => {
          checkBinding()
          return request(url, init)
        },
      })
      checkBinding()
      if (typeof folderId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(folderId)) throw new Error('Folder')
      run(
        `UPDATE drive_links SET synced=?,last_success=?,folder=?,due=0,attempts=0,error=''
        WHERE owner=? AND binding=?`,
        row.revision,
        clock(),
        folderId,
        owner,
        binding,
      )
    } catch (error) {
      if (abort.signal.aborted) return
      if (error?.expired) {
        run(
          'UPDATE drive_links SET secret=NULL,error=? WHERE owner=? AND binding=?',
          'Google 授权已失效，请重新连接',
          owner,
          binding,
        )
      } else {
        const retry = clock() + minute * Math.min(60, 2 ** row.attempts)
        run(
          'UPDATE drive_links SET due=?,attempts=attempts+1,error=? WHERE owner=? AND binding=?',
          retry,
          error?.status === 403
            ? '请检查 Drive API 是否开启及云端空间，稍后将重试'
            : '备份未完成，稍后自动重试',
          owner,
          binding,
        )
      }
    } finally {
      active.delete(owner)
    }
  }
  async function tick() {
    if (stopped || busy) return
    busy = true
    try {
      run('DELETE FROM drive_oauth WHERE expires<=?', clock())
      const client = config()
      if (!redirectUrl || !client) return
      const jobs = db
        .prepare(
          `SELECT d.* FROM drive_links d JOIN users u ON u.id=d.owner
        WHERE u.disabled=0 AND d.client=? AND d.secret IS NOT NULL AND d.revision>d.synced AND d.due<=?
        ORDER BY d.due, d.last_success LIMIT 4`,
        )
        .all(hash(client.clientId), clock())
      await Promise.allSettled(jobs.map((row) => backup(row, client)))
    } finally {
      busy = false
    }
  }
  function close() {
    stopped = true
    for (const task of active.values()) task.abort()
  }
  async function handle({ method, path, user, body = {}, url, sid }) {
    if (path !== '/api/drive' && !path.startsWith('/api/drive/')) return
    const owner = user?.id
    const account = owner && get('SELECT admin FROM users WHERE id=? AND disabled=0', owner)
    if (!account) fail(401, '请先登录')
    switch (method + ' ' + path) {
      case 'GET /api/drive':
        break
      case 'POST /api/drive/config':
        configure(account.admin, body)
        break
      case 'POST /api/drive/connect':
        return authorize(owner, sid)
      case 'GET /api/drive/callback':
        return callback(owner, sid, url)
      case 'POST /api/drive/disconnect':
        disconnect(owner)
        break
      case 'POST /api/drive/backup':
        if (originError) fail(409, originError)
        if (!status(owner).connected) fail(409, '请先连接 Google Drive')
        run("UPDATE drive_links SET revision=revision+1,due=0,error='' WHERE owner=?", owner)
        break
      default:
        return
    }
    return status(owner)
  }
  return { handle, tick, close }
}
