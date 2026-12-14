import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const modelId = (name) => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:+@-]{0,149}$/.test(name)
const efforts = ['auto', 'low', 'medium', 'high', 'xhigh']
const protocols = ['responses', 'chat']
const split = (s) =>
  (s || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
const builtins = [
  ['OpenAI', 'https://api.openai.com/v1', 'responses'],
  ['OpenRouter', 'https://openrouter.ai/api/v1', 'responses'],
  ['DeepSeek', 'https://api.deepseek.com/v1', 'chat'],
  ['阿里云百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'chat'],
]

// Only the deployment operator can extend this list. Never accept a target URL
// from a request, follow redirects, or attach the site credential to a personal provider.
function providers(extra) {
  const list = builtins.map(([name, url, protocol]) => ({ name, url, protocol }))
  for (const item of split(extra)) {
    const endpoint = new URL(item)
    if (
      endpoint.protocol !== 'https:' ||
      endpoint.password ||
      endpoint.username ||
      endpoint.hash ||
      endpoint.search ||
      !/^\/[a-zA-Z0-9._/-]*$/.test(endpoint.pathname)
    ) {
      throw new Error('AI_PROVIDER_URLS 需要不含凭据和参数的 HTTPS 地址')
    }
    const url = endpoint.href.replace(/\/+$/, '')
    if (!list.some((p) => p.url === url)) list.push({ name: endpoint.host, url, protocol: 'responses' })
  }
  return list
}

export function createAISettings(db, { dataDir, ApiError, env = process.env }) {
  const catalog = providers(env.AI_PROVIDER_URLS)
  const models = [...new Set([env.AI_MODEL, ...split(env.AI_MODELS)].filter(modelId))]
  const configured = !!(env.AI_BASE_URL && env.AI_API_KEY && models.length)
  const protocol = env.AI_PROTOCOL === 'chat' ? 'chat' : 'responses'
  const defaultEffort = efforts.includes(env.AI_REASONING_EFFORT) ? env.AI_REASONING_EFFORT : 'auto'
  // The installation secret is created by createMail on initial setup. Derive a
  // different key so that a mail ciphertext can never be accepted as an AI credential.
  const key = hkdfSync('sha256', readFileSync(join(dataDir, '.mail-key')), '', 'mantu:ai-credential:v1', 32)
  function encrypt(secret, binding) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(binding))
    const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  }
  function decrypt(value, binding) {
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      cipher.setAAD(Buffer.from(binding))
      cipher.setAuthTag(value.subarray(12, 28))
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8')
    } catch {
      throw new ApiError(409, '个人密钥不可用，请重新设置')
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS ai_settings (
    owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('site','personal')),
    site_model TEXT, site_effort TEXT, provider TEXT, protocol TEXT, model TEXT, effort TEXT, secret BLOB
  )`)
  const lookup = db.prepare('SELECT * FROM ai_settings WHERE owner=?')
  function read(id) {
    const row = lookup.get(id)
    return {
      revision: row?.revision ?? 0,
      codex:
        !!env.MANTU_CODEX_BIN &&
        (row?.mode === 'personal'
          ? row.protocol !== 'chat' && !!row.secret
          : protocol !== 'chat' && configured),
      mode: row?.mode ?? 'site',
      site: {
        configured,
        models,
        protocol,
        model: models.includes(row?.site_model) ? row.site_model : models[0] || '',
        effort: row?.site_effort || defaultEffort,
      },
      personal: {
        configured: !!row?.secret,
        provider: row?.provider || catalog[0].url,
        protocol: row?.protocol || 'responses',
        model: row?.model || '',
        effort: row?.effort || 'auto',
      },
      providers: catalog,
    }
  }
  const binding = (id, provider) => JSON.stringify([id, provider])
  const fail = (line) => {
    throw new ApiError(400, line)
  }
  function update(id, body, remove = false) {
    const row = lookup.get(id)
    const revision = row?.revision || 0
    if (body.revision !== revision) throw new ApiError(409, 'AI 设置已在其他页面修改，请重新打开')
    if (remove) {
      db.prepare(
        `UPDATE ai_settings SET mode='site',revision=revision+1,provider=NULL,
        protocol=NULL,model=NULL,effort=NULL,secret=NULL WHERE owner=?`,
      ).run(id)
      return read(id)
    }
    const { mode, model, effort, protocol: kind, provider, apiKey } = body
    if (!efforts.includes(effort)) fail('请选择支持的推理强度')
    if (!modelId(model)) fail('请填写有效的模型名称')
    if (mode === 'site') {
      if (!configured || !models.includes(model) || apiKey || provider) fail('该站点模型不可用')
      db.prepare(
        `INSERT INTO ai_settings(owner,revision,mode,site_model,site_effort)
        VALUES(?,1,'site',?,?) ON CONFLICT(owner) DO UPDATE SET revision=revision+1, mode='site',
        site_model=excluded.site_model,site_effort=excluded.site_effort`,
      ).run(id, model, effort)
    } else if (mode === 'personal') {
      if (!catalog.some((p) => p.url === provider) || !protocols.includes(kind)) fail('请选择可信服务和接口')
      let secret
      if (apiKey !== undefined && apiKey !== '') {
        if (typeof apiKey !== 'string' || !/^[!-~]{8,1024}$/.test(apiKey)) fail('请检查 API 密钥格式')
        if (apiKey === env.AI_API_KEY) fail('请使用独立的个人密钥')
        secret = encrypt(apiKey, binding(id, provider))
      } else if (row?.secret && row.provider === provider) secret = row.secret
      else fail('首次设置或切换服务时请填写个人密钥')
      db.prepare(
        `INSERT INTO ai_settings(owner,revision,mode,provider,protocol,model,effort,secret)
        VALUES(?,1,'personal',?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET revision=revision+1,mode='personal',
        provider=excluded.provider,protocol=excluded.protocol,model=excluded.model,
        effort=excluded.effort,secret=excluded.secret`,
      ).run(id, provider, kind, model, effort, secret)
    } else fail('请选择 AI 服务')
    return read(id)
  }
  function select(id, revision) {
    const data = read(id)
    if (revision !== undefined && revision !== data.revision)
      throw new ApiError(409, 'AI 设置有变化，请重新打开助手')
    if (data.mode === 'site')
      return {
        model: data.site.model || undefined,
        effort: data.site.effort,
        protocol: data.site.protocol,
      }
    const { provider, model, effort, protocol } = data.personal
    if (!data.personal.configured || !catalog.some((p) => p.url === provider))
      throw new ApiError(409, '个人服务已不可用，请重新设置')
    return {
      personal: true,
      baseUrl: provider,
      model,
      effort,
      protocol,
      apiKey: decrypt(lookup.get(id).secret, binding(id, provider)),
    }
  }
  return { read, update, select }
}
