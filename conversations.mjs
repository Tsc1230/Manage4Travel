import { randomUUID } from 'node:crypto'
import { mapLinks, retainedUrl } from './web-evidence.mjs'

const root = '/api/conversations'
const fields = 'id,trip_id AS tripId,title,version,updated AS updatedAt'
const statuses = ['applied', 'dismissed', 'undone']

function storedText(value) {
  const text = String(value ?? '')
    .trim()
    .toWellFormed()
    .replace(/data:image\/[^;,\s]+;base64,[\w+/=]+/gi, '[图片]')
  return mapLinks(text, (link) => retainedUrl(link) || '[已隐藏链接]')
}

// Do not persist request payloads or provider responses. Each row is one
// complete exchange, including the validated proposal for reopening the chat.
function replyFor(turn, result) {
  const reply = { role: 'assistant', content: storedText(result.reply), tripVersion: turn.tripVersion }
  if (result.engine === 'codex') reply.engine = 'codex'
  if (turn.imageMode) reply.imageMode = turn.imageMode
  if (result.notice) reply.notice = storedText(result.notice)
  if (result.activity?.length) reply.activity = result.activity.slice(0, 32).map(storedText)
  if (result.sources?.length)
    reply.sources = result.sources.slice(0, 12).map((source) => {
      const url = retainedUrl(source.url)
      // Keep the position so later [n] references still point at the right page.
      return url ? { url, title: storedText(source.title) || new URL(url).hostname } : { url: '', title: '' }
    })
  if (result.changes?.length) reply.changes = result.changes
  return reply
}

export function createConversations(db, { ApiError, sharing }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations(
      id TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      trip_id TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_list ON conversations(account,trip_id,updated DESC);
    CREATE TABLE IF NOT EXISTS conversation_turns(
      id INTEGER PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL, answer TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_messages ON conversation_turns(conversation,id);
    CREATE INDEX IF NOT EXISTS conversation_bytes ON conversation_turns(
      conversation, length(CAST(prompt AS BLOB))+length(CAST(answer AS BLOB))
    );
    -- trip_id is the user's visible trip ID. The sample can be discussed before
    -- it is saved. Real trip deletion and lost access both clear the private log.
    CREATE TRIGGER IF NOT EXISTS clear_trip_conversations AFTER DELETE ON trips BEGIN
      DELETE FROM conversations WHERE account=OLD.owner AND trip_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS clear_member_conversations AFTER DELETE ON trip_members BEGIN
      DELETE FROM conversations WHERE account=OLD.member AND trip_id='shared_' || OLD.owner || '_' || OLD.trip_id;
    END;
  `)
  const fail = (code, message) => {
    throw new ApiError(code, message)
  }
  const conflict = () => fail(409, '对话已更新，请重新打开后再试')
  const get = (sql, ...params) => db.prepare(sql).get(...params)
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const run = (sql, ...params) => db.prepare(sql).run(...params)
  function write(fn) {
    db.exec('SAVEPOINT mantu_chat')
    try {
      const value = fn()
      db.exec('RELEASE mantu_chat')
      return value
    } catch (error) {
      db.exec('ROLLBACK TO mantu_chat; RELEASE mantu_chat')
      throw error
    }
  }
  function canRead(user, tripId) {
    if (typeof tripId !== 'string' || !/^[a-zA-Z0-9_-]{1,130}$/.test(tripId)) fail(400, '请选择行程')
    if (tripId !== 'kyoto-sample') {
      if (!sharing.handle({ method: 'GET', path: '/api/trips/' + tripId, user })?.trip) fail(404, '找不到行程')
    } else if (!get('SELECT 1 FROM users WHERE id=? AND disabled=0', user.id)) fail(401, '请先登录')
  }
  function lookup(user, id) {
    if (typeof id !== 'string' || !user?.id) fail(400, '请选择对话')
    const current = get('SELECT ' + fields + ' FROM conversations WHERE account=? AND id=?', user.id, id)
    if (!current) fail(404, '对话不存在或已删除')
    canRead(user, current.tripId)
    return current
  }
  function updated(user) {
    const { latest } = get('SELECT max(updated) AS latest FROM conversations WHERE account=?', user.id)
    return Math.max(Date.now(), latest + 1)
  }
  function advance(user, current, title = current.title) {
    const updatedAt = updated(user)
    if (
      !run(
        'UPDATE conversations SET title=?,version=version+1,updated=? WHERE id=? AND account=? AND version=?',
        title,
        updatedAt,
        current.id,
        user.id,
        current.version,
      ).changes
    )
      conflict()
    return { ...current, title, version: current.version + 1, updatedAt }
  }
  function capacity(user, id) {
    if (get('SELECT count(*) AS n FROM conversation_turns WHERE conversation=?', id).n >= 100)
      fail(413, '此对话已满，请新建对话')
    const { used } = get(
      `SELECT coalesce(sum(length(CAST(t.prompt AS BLOB))+length(CAST(t.answer AS BLOB))),0) AS used
      FROM conversations c JOIN conversation_turns t ON t.conversation=c.id WHERE c.account=?`,
      user.id,
    )
    if (used >= 16 * 1024 * 1024) fail(413, '对话空间已满，请删除不需要的对话')
    return 16 * 1024 * 1024 - used
  }
  function begin(user, body) {
    const current = lookup(user, body.conversationId)
    if (body.trip?.id !== current.tripId) fail(400, '对话与当前行程不符')
    if (body.conversationVersion !== current.version) conflict()
    const tripVersion = body.trip.version ?? 0
    if (!Number.isSafeInteger(tripVersion) || tripVersion < 0) fail(400, '请检查行程版本')
    capacity(user, current.id)
    const count = Array.isArray(body.images) ? body.images.length : 0
    const imageMode = count ? (body.imageMode ?? 'plan') : undefined
    const label = count
      ? '[' + (imageMode === 'memory' ? '补记旅行' : '规划行程') + ' · ' + count + ' 张图片]\n'
      : ''
    if (
      (body.message !== undefined && (typeof body.message !== 'string' || body.message.length > 2000)) ||
      count > 4 ||
      (count && !['plan', 'memory'].includes(imageMode))
    )
      fail(400, '请检查消息内容')
    const prompt = (label + storedText(body.message)).trim()
    if (!prompt) fail(400, '请填写消息或添加图片')
    const rows = all(
      `SELECT prompt,answer FROM conversation_turns
      WHERE conversation=? ORDER BY id DESC LIMIT 5`,
      current.id,
    )
    const last = rows.length && JSON.parse(rows[0].answer)
    const pendingPreview =
      last?.tripVersion === tripVersion && !last.status && last.changes?.length ? last.changes : undefined
    const history = rows.reverse().flatMap((row) => [
      { role: 'user', content: row.prompt },
      { role: 'assistant', content: JSON.parse(row.answer).content },
    ])
    return { id: current.id, version: current.version, tripVersion, imageMode, prompt, history, pendingPreview }
  }
  function finish(user, turn, result) {
    return write(() => {
      const current = lookup(user, turn.id)
      if (current.version !== turn.version) conflict()
      const reply = replyFor(turn, result)
      const answer = JSON.stringify(reply)
      if (!reply.content || Buffer.byteLength(answer) > 192 * 1024 || /data:image\//i.test(answer))
        fail(502, '助手返回的内容无法保存，请重试')
      if (Buffer.byteLength(answer) + Buffer.byteLength(turn.prompt) > capacity(user, current.id))
        fail(413, '对话空间不足，请删除不需要的对话')
      run(
        'INSERT INTO conversation_turns(conversation,prompt,answer) VALUES(?,?,?)',
        current.id,
        turn.prompt,
        answer,
      )
      const title =
        current.version === 0 ? [...turn.prompt.replace(/\s+/g, ' ')].slice(0, 32).join('') : current.title
      return advance(user, current, title)
    })
  }
  function create(user, tripId) {
    canRead(user, tripId)
    if (get('SELECT count(*) AS n FROM conversations WHERE account=?', user.id).n >= 200)
      fail(413, '对话数量已达上限，请删除不需要的对话')
    const id = randomUUID(),
      title = '新对话',
      updatedAt = updated(user)
    run(
      'INSERT INTO conversations(id,account,trip_id,title,updated) VALUES(?,?,?,?,?)',
      id,
      user.id,
      tripId,
      title,
      updatedAt,
    )
    return { conversation: { id, tripId, title, version: 0, updatedAt } }
  }
  function patch(user, current, body) {
    if (body.version !== undefined && current.version !== body.version) conflict()
    if (body.title !== undefined && body.status === undefined) {
      if (
        typeof body.title !== 'string' ||
        !body.title.trim() ||
        body.title.length > 80 ||
        /[\x00-\x1f\x7f]/.test(body.title)
      )
        fail(400, '对话标题应为 1 至 80 个字符')
      return { conversation: advance(user, current, storedText(body.title)) }
    }
    if (body.title !== undefined || !statuses.includes(body.status) || body.version === undefined)
      fail(400, '请检查对话操作')
    const last = get(
      'SELECT id,answer FROM conversation_turns WHERE conversation=? ORDER BY id DESC LIMIT 1',
      current.id,
    )
    const message = last && JSON.parse(last.answer)
    if (
      !message?.changes?.length ||
      (body.status === 'undone' ? message.status !== 'applied' : message.status !== undefined)
    )
      conflict()
    message.status = body.status
    run('UPDATE conversation_turns SET answer=? WHERE id=?', JSON.stringify(message), last.id)
    return { conversation: advance(user, current) }
  }
  function handle({ method, path, user, body = {}, url }) {
    if (path !== root && !path.startsWith(root + '/')) return
    if (!user?.id) fail(401, '请先登录')
    if (path === root) {
      if (method === 'POST') return write(() => create(user, body.tripId))
      if (method !== 'GET') return
      const tripId = url?.searchParams.get('trip')
      canRead(user, tripId)
      return {
        conversations: all(
          'SELECT ' + fields + ' FROM conversations WHERE account=? AND trip_id=? ORDER BY updated DESC',
          user.id,
          tripId,
        ),
      }
    }
    const id = path.slice(root.length + 1)
    if (method === 'GET') {
      const conversation = lookup(user, id)
      const messages = all(
        'SELECT prompt,answer FROM conversation_turns WHERE conversation=? ORDER BY id',
        id,
      ).flatMap((row) => [{ role: 'user', content: row.prompt }, JSON.parse(row.answer)])
      return { conversation, messages }
    }
    return write(() => {
      const current = lookup(user, id)
      if (method === 'DELETE') {
        run('DELETE FROM conversations WHERE id=? AND account=?', id, user.id)
        return { ok: true }
      }
      if (method === 'PATCH') return patch(user, current, body)
    })
  }
  return { handle, begin, finish }
}
