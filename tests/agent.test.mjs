import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAgent } from '../agent.mjs'
import { createRoamServer } from '../server.mjs'

const place = { name: '京都站', address: '日本 京都市', lat: 34.985, lng: 135.758 }
const stop = { ...place, id: 'station', start: '10:00', end: '11:00', photo: 'PRIVATE' }
const trip = { title: '京都', days: [{ stops: [stop] }], destination: place, checklist: ['PRIVATE'] }
const chat = {
  kind: 'chat',
  trip,
  message: '帮我调整明天的安排',
  day: 0,
  history: [{ role: 'user', content: '节奏慢些' }],
}
const guide = { kind: 'guide', place: stop, destination: '京都', date: '2027-04-03' }
const config = { baseUrl: 'https://proxy.example/v1/', apiKey: 'TEST', model: 'test-model' }
const message = (text, annotations = []) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations }],
})
const completed = (...output) => ({ output, status: 'completed' })
const proposal = (changes) => Response.json(completed(message(JSON.stringify({ reply: '建议调整', changes }))))
const runWith = (request) => createAgent({ ...config, request })

test('助手必须登录，提案不修改行程，不发送无关私人字段', async (t) => {
  let calls = 0
  const agent = runWith(async (url, init) => {
    calls++
    assert.equal(url, config.baseUrl + 'responses')
    assert.equal(init.headers.Authorization, 'Bearer TEST')
    assert.doesNotMatch(init.body, /PRIVATE/)
    const body = JSON.parse(init.body)
    assert.equal(body.store, false)
    assert.equal(body.tools[0].type, 'web_search')
    assert.equal(JSON.parse(body.input[0].content).currentDay, 1)
    return proposal([{ op: 'rename', name: '京都慢游', extra: 'PRIVATE' }])
  })
  const dataDir = await mkdtemp(join(tmpdir(), 'mantu-agent-'))
  const server = createRoamServer({ dataDir, agent, inviteCode: '', secureCookie: false })
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/'
  const post = (name, body, cookie = '') =>
    fetch(base + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    })
  assert.equal((await post('agent', chat)).status, 401)
  const register = await post('register', { username: '旅行家', password: 'example123' })
  const cookie = register.headers.get('set-cookie').split(';')[0]
  const result = await post('agent', chat, cookie)
  assert.deepEqual(await result.json(), { reply: '建议调整', changes: [{ op: 'rename', name: '京都慢游' }] })
  const saved = await fetch(base + 'trips', { headers: { cookie } })
  assert.deepEqual(await saved.json(), { trips: [] })
  assert.equal((await post('agent', { ...chat, day: 4 }, cookie)).status, 400)
  assert.equal(calls, 1)
})

test('按顺序验证所有改动及时间，移除后不能再次使用原编号', async () => {
  const changes = [
    { op: 'extend' },
    { op: 'move', id: 'station', day: 2, position: 1 },
    { op: 'update', id: 'station', start: '09:30', mode: 'train' },
    { op: 'remove', id: 'station' },
    { op: 'add', ...place, day: 2, note: '先寄存行李' },
  ]
  const answer = await runWith(async () => proposal(changes))(1, chat)
  assert.deepEqual(answer.changes, changes)
  for (const invalid of [
    { op: 'remove', id: 'station' },
    { op: 'add', day: 1, ...place, lng: 200 },
    { op: 'add', day: 1, ...place, start: '24:30' },
    { op: 'add', day: 3, ...place },
    { op: 'deleteAll' },
    { op: 'add', day: 1, ...place, position: 12 },
  ]) {
    await assert.rejects(runWith(async () => proposal([...changes, invalid]))(1, chat), { status: 502 })
  }
  await assert.rejects(runWith(async () => proposal(Array(25).fill({ op: 'extend' })))(1, chat), {
    status: 502,
  })
})

test('攻略解析 SSE 和网页元数据，去除无来源的小红书说法及伪造网址', async () => {
  const source = { title: '交通指南', url: 'https://example.jp/rail' }
  const raw = '从中央口出站。'
  const agent = runWith(async (_, { body }) => {
    const input = JSON.parse(body)
    assert.equal(input.tools[0].type, 'web_search')
    assert.match(input.instructions, /site:xiaohongshu.com/)
    assert.doesNotMatch(body, /PRIVATE/)
    const response = completed(
      {
        type: 'web_search_call',
        action: { sources: [source, { url: 'javascript:void(0)' }, { url: 'https://visit.example.jp/' }] },
      },
      message(raw + '\n据小红书游客称这里总是免费。\nhttps://forged.example/', [
        { type: 'url_citation', start_index: 0, end_index: raw.length, ...source },
      ]),
    )
    return new Response(
      'event: response.completed\ndata: ' +
        JSON.stringify({ type: 'response.completed', response }) +
        '\n\ndata: [DONE]\n',
    )
  })
  const result = await agent(1, guide)
  assert.ok(result.text.includes(raw + '[1]'))
  assert.doesNotMatch(result.text, /免费|forged/)
  assert.match(result.text, /未获取到可核验的小红书笔记/)
  assert.deepEqual(result.sources, [source, { url: 'https://visit.example.jp/', title: 'visit.example.jp' }])
  assert.equal(new URL(result.xiaohongshuUrl).searchParams.get('keyword'), '京都 京都站 攻略')
  assert.ok(result.createdAt > 0)
})

test('攻略无有效网页来源时提示失败，代理不支持 include 时可使用引用元数据', async () => {
  const missing = runWith(async () => Response.json(completed(message('https://website.example'))))
  await assert.rejects(missing(1, guide), { status: 502 })
  const agent = runWith(async (_, { body }) => {
    if (JSON.parse(body).include) return new Response(null, { status: 400 })
    return Response.json(
      completed(
        message('小红书笔记中的路线。', [
          { type: 'url_citation', url: 'https://www.xiaohongshu.com/explore/example', title: '车站路线' },
        ]),
      ),
    )
  })
  const result = await agent(1, guide)
  assert.equal(result.text, '小红书笔记中的路线。')
  assert.equal(result.sources.length, 1)
})

test('保留同一个标记上的多条引用，只有检索结果时不宣称读过笔记', async () => {
  const links = ['https://example.jp/a', 'https://example.jp/b']
  const text = '先到车站。'
  const tag = '\ue200cite\ue202source1\ue202source2\ue201'
  const citations = links.map((url) => ({
    type: 'url_citation',
    url,
    start_index: text.length,
    end_index: text.length + tag.length,
  }))
  const agent = runWith(async () =>
    Response.json(
      completed(
        { type: 'web_search_call', action: { sources: [{ url: 'https://www.xiaohongshu.com/explore/post' }] } },
        message(text + tag + '然后步行。小红书推荐。', citations),
      ),
    ),
  )
  const result = await agent(1, guide)
  assert.ok(result.text.includes(text + '[1][2]然后步行。'))
  assert.doesNotMatch(result.text, /推荐/)
  assert.equal(result.sources.length, 2)
})

test('参数及服务错误不会泄露上游响应，限流按账号独立计算', async () => {
  const agent = runWith(async () => proposal([]))
  await assert.rejects(agent(1, { ...chat, history: [{ role: 'system', content: 'test' }] }), { status: 400 })
  await assert.rejects(agent(1, { ...chat, trip: { days: [null] } }), { status: 400 })
  await assert.rejects(createAgent({ apiKey: '' })(1, chat), { status: 503 })
  const failed = runWith(async () => new Response('PRIVATE', { status: 403 }))
  await assert.rejects(failed(1, chat), (e) => e.status === 502 && !e.message.includes('PRIVATE'))
  for (let i = 0; i < 20; i++) await agent(1, chat)
  await assert.rejects(agent(1, chat), { status: 429 })
  assert.deepEqual((await agent(2, chat)).changes, [])
})

test('如综合检索遗漏小红书则补搜，并将未读取的链接单独返回', async () => {
  let calls = 0
  const note = { title: '相关游记', url: 'https://www.xiaohongshu.com/explore/a1b2' }
  const agent = runWith(async (_, { body }) => {
    calls++
    if (calls === 1)
      return Response.json(
        completed(
          { type: 'web_search_call', action: { queries: ['京都站 游览'] } },
          message('游览指南。', [{ type: 'url_citation', url: 'https://example.net/guide' }]),
        ),
      )
    assert.deepEqual(JSON.parse(body).tools[0].filters.allowed_domains, ['xiaohongshu.com'])
    return Response.json(
      completed({
        type: 'web_search_call',
        action: { sources: [note, note, { url: 'https://www.xiaohongshu.com/login' }] },
      }),
    )
  })
  const result = await agent(1, guide)
  assert.equal(calls, 2)
  assert.equal(result.searchedNotes, true)
  assert.deepEqual(result.noteLinks, [note])
  assert.equal(result.sources.length, 1)
})
test('助手只推荐物品，已有清单不外发', async () => {
  const pack = { op: 'pack', name: '折叠坐垫' }
  const answer = await runWith(async (_, { body }) => {
    assert.doesNotMatch(body, /PRIVATE/)
    return proposal([pack])
  })(1, chat)
  assert.deepEqual(answer.changes, [pack])
})
