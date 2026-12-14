import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAgent } from '../agent.mjs'
import { createRoamServer } from '../server.mjs'

const site = { mode: 'site', model: 'second', effort: 'high' }
const own = {
  mode: 'personal',
  provider: 'https://api.openai.com/v1',
  protocol: 'responses',
  model: 'own-model',
  effort: 'medium',
}
const ask = { kind: 'chat', message: '介绍第一天的安排', trip: { title: '漫游', days: [{ stops: [] }] } }
const guide = { kind: 'guide', place: { name: '湖边', lat: 30, lng: 100 }, destination: '示例' }
const content = JSON.stringify({ reply: '好的', changes: [] })
async function fixture(t, configured = true) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mantu-models-'))
  const requests = []
  const env = configured
    ? {
        AI_BASE_URL: 'https://example.org/site/v1',
        AI_MODEL: 'first',
        AI_MODELS: 'first,second',
        AI_API_KEY: randomUUID(),
        AI_PROVIDER_URLS: 'https://provider.example.org/v1',
      }
    : {}
  const agent = createAgent({
    baseUrl: env.AI_BASE_URL || '',
    apiKey: env.AI_API_KEY || '',
    model: env.AI_MODEL || '',
    request: async (url, options) => {
      const body = JSON.parse(options.body)
      requests.push({ url, body, auth: options.headers.Authorization, redirect: options.redirect })
      if (body.model === 'refuse') return new Response(options.headers.Authorization, { status: 401 })
      if (body.messages) return Response.json({ choices: [{ message: { content } }] })
      if (body.tool_choice === 'required')
        return Response.json({
          output: [
            {
              type: 'web_search_call',
              action: { query: 'lake', sources: [{ url: 'https://example.org/lake' }] },
            },
            { type: 'message', content: [{ type: 'output_text', text: '湖边步行。' }] },
          ],
        })
      return Response.json({ output_text: content })
    },
  })
  const server = createRoamServer({
    aiEnv: env,
    agent,
    dataDir,
    secureCookie: false,
    trustProxy: false,
    mailWorker: false,
    inviteCode: '',
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const db = new DatabaseSync(join(dataDir, 'roam.sqlite'))
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const secrets = [env.AI_API_KEY].filter(Boolean)
  const apiKey = randomUUID()
  secrets.push(apiKey)
  async function api(cookie, path, body, status = 200) {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await r.text()
    for (const key of secrets)
      assert.equal(text.includes(key), false, 'response must never include credentials')
    assert.equal(r.status, status, text)
    const result = JSON.parse(text)
    return path === 'register' ? r.headers.get('set-cookie').split(';')[0] : result
  }
  const a = await api('', 'register', { username: 'Alice', password: randomUUID() })
  const b = await api('', 'register', { username: 'Bob', password: randomUUID() })
  return { db, requests, apiKey, env, api, a, b }
}

test('站点模型只允许白名单，偏好按账号隔离，攻略补搜沿用模型和强度', async (t) => {
  const { a, b, api, requests, env } = await fixture(t)
  await api('', 'ai-settings', undefined, 401)
  const prefs = await api(a, 'ai-settings')
  assert.deepEqual(prefs.site.models, ['first', 'second'])
  assert.equal(JSON.stringify(prefs).includes(env.AI_BASE_URL), false)
  await api(a, 'ai-settings', { ...site, model: 'not-allowed', revision: 0 }, 400)
  await api(a, 'ai-settings', { ...site, effort: 'invalid', revision: 0 }, 400)
  await api(a, 'ai-settings', { ...site, revision: 0 })
  await api(a, 'ai-settings', { ...site, revision: 0 }, 409)
  await api(a, 'agent', { ...ask, revision: 0 }, 409)
  await api(a, 'agent', {
    ...ask,
    revision: 1,
    model: 'forged',
    apiKey: 'forged',
    baseUrl: 'https://forged.example',
  })
  await api(a, 'agent', guide)
  assert.equal(requests.length, 3)
  for (const item of requests) {
    assert.equal(item.url, env.AI_BASE_URL + '/responses')
    assert.equal(item.body.model, 'second')
    assert.equal(item.body.reasoning.effort, 'high')
    assert.equal(item.auth, 'Bearer ' + env.AI_API_KEY)
    assert.equal(item.redirect, 'error')
  }
  assert.equal((await api(a, 'quota')).used, 4)
  await api(b, 'agent', ask)
  assert.equal(requests.at(-1).body.model, 'first')
  assert.equal(requests.at(-1).body.reasoning, undefined)
})

test('个人密钥按账号和服务商加密绑定，不使用共享额度，禁止跨服务复用，支持删除', async (t) => {
  const { a, b, api, db, requests, apiKey } = await fixture(t)
  await api(a, 'ai-settings', { ...own, revision: 0, apiKey, provider: 'https://not-allowed.example/v1' }, 400)
  await api(a, 'ai-settings', { ...own, revision: 0 }, 400)
  const result = await api(a, 'ai-settings', { ...own, revision: 0, apiKey })
  assert.equal(result.personal.configured, true)
  const blob = db.prepare('SELECT secret FROM ai_settings WHERE owner=1').get().secret
  assert.equal(Buffer.from(blob).includes(apiKey), false)
  assert.equal((await api(b, 'ai-settings')).personal.configured, false)
  await api(a, 'agent', ask)
  assert.equal(requests[0].auth, 'Bearer ' + apiKey)
  assert.equal(requests[0].body.model, own.model)
  assert.equal(requests[0].url, own.provider + '/responses')
  assert.equal((await api(a, 'quota')).used, 0)
  await api(a, 'ai-settings', { ...own, revision: 1, provider: 'https://provider.example.org/v1' }, 400)
  await api(a, 'ai-settings', { ...site, revision: 1 })
  await api(a, 'ai-settings', { ...own, revision: 2, effort: 'auto' })
  await api(a, 'agent', ask)
  assert.equal(requests[1].body.reasoning, undefined)
  await api(b, 'ai-settings', { ...own, revision: 0, apiKey: randomUUID() })
  db.prepare('UPDATE ai_settings SET secret=? WHERE owner=2').run(blob)
  await api(b, 'agent', ask, 409)
  const restored = await api(a, 'ai-settings/remove', { revision: 3 })
  assert.equal(restored.mode, 'site')
  assert.equal(restored.personal.configured, false)
  assert.equal(db.prepare('SELECT secret FROM ai_settings WHERE owner=1').get().secret, null)
  assert.equal(requests.length, 2)
})

test('无站点密钥仍可自配 Chat Completions，联网攻略不借用其他密钥，停用权限仍生效', async (t) => {
  const { a, api, requests, apiKey, db } = await fixture(t, false)
  assert.equal((await api(a, 'ai-settings')).site.configured, false)
  await api(a, 'ai-settings', { ...own, protocol: 'chat', revision: 0, apiKey })
  await api(a, 'agent', ask)
  assert.equal(requests[0].url, own.provider + '/chat/completions')
  assert.equal(requests[0].body.reasoning_effort, 'medium')
  assert.deepEqual(
    requests[0].body.messages.map((m) => m.role),
    ['system', 'user'],
  )
  await api(a, 'agent', guide, 400)
  db.exec('UPDATE ai_policy SET points=0')
  await api(a, 'agent', ask, 403)
  assert.equal(requests.length, 1)
  db.exec('UPDATE ai_policy SET points=200')
  await api(a, 'ai-settings', { ...own, model: 'refuse', revision: 1 })
  await api(a, 'agent', ask, 502)
  assert.equal(requests.length, 2)
})
