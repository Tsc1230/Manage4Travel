import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createAgent } from '../agent.mjs'

const source = { url: 'https://visit.example.org/day?id=42', title: '行程明细' }
const extra = { url: 'https://visit.example.org/other', title: '其他套餐' }
const image =
  'data:image/jpeg;base64,' +
  readFileSync(new URL('../public/photos/inari.jpg', import.meta.url)).toString('base64')
const chat = {
  kind: 'chat',
  message: '检查行程安排',
  day: 0,
  trip: {
    id: 'PRIVATE-trip-id',
    title: 'PRIVATE-title',
    destination: { name: '京都' },
    start: '2027-04-10',
    days: [
      {
        stops: [
          {
            id: 'st1',
            name: 'PRIVATE-place',
            lat: 35,
            lng: 135,
            note: 'PRIVATE-note https://old.example.org/stay',
          },
        ],
      },
    ],
  },
  history: [{ role: 'user', content: 'PRIVATE-history https://old.example.org/draft' }],
}
const visit = { ...chat, message: '请帮我读 ' + source.url }
const output = (...items) => ({ status: 'completed', output: items })
const annotation = (s) => ({ type: 'url_citation', ...s })
const answer = (text, refs = []) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations: refs.map(annotation) }],
})
const plan = (reply = '可以安排。', refs = []) => answer(JSON.stringify({ reply, changes: [] }), refs)
const page = (url = source.url, status = 'completed') => ({
  type: 'web_search_call',
  status,
  action: { type: 'open_page', url },
})
const search = {
  type: 'web_search_call',
  status: 'completed',
  action: { type: 'search', sources: [source, extra] },
}
const research = output(page(), answer('有两个景点。', [source]))
const tool = (name, call_id, args = {}) => ({
  type: 'function_call',
  name,
  call_id,
  arguments: JSON.stringify(args),
})

// No network or real credentials. Record actual requests rather than asserting
// inside a provider callback, where errors are intentionally masked by the agent.
function mock(
  responses,
  executeTool = async () => {
    throw new Error('Unexpected tool')
  },
) {
  const requests = [],
    progress = []
  const run = createAgent({
    baseUrl: 'https://site.example.org/v1',
    apiKey: 'mock-site',
    model: 'mock-site-model',
    executeTool,
    request: async (url, init) => {
      const index = requests.length
      requests.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) })
      const res = responses[index]
      return res ? Response.json(res) : new Response(null, { status: 500 })
    },
  })
  return {
    requests,
    progress,
    send: (body = chat, selected = {}, id = 7) =>
      run(id, body, undefined, selected, (stage) => progress.push(stage)),
  }
}

test('指定链接单独核实，首轮不附照片或私人行程，第二轮保留有效来源和剩余工具预算', async () => {
  const first = output(
    search,
    page(),
    { type: 'web_search_call', status: 'completed', action: { type: 'find_in_page', url: source.url } },
    answer('行程含清水寺。[行程](' + source.url + ')', [source]),
  )
  const { send, requests, progress } = mock([
    first,
    output(plan('可去清水寺[1]。[77] https://fake.example.org/')),
  ])
  const result = await send({
    ...visit,
    message: visit.message + '&utm_source=PRIVATE-tracker 联系 person@example.org 13800000000',
    images: [image],
    imageMode: 'plan',
  })
  assert.equal(requests.length, 2)
  const [preflight, planner] = requests.map((r) => r.body)
  assert.equal(preflight.tool_choice, 'required')
  assert.equal(preflight.max_tool_calls, 5)
  assert.deepEqual(
    preflight.tools.map((t) => t.type),
    ['web_search'],
  )
  assert.ok(preflight.include.includes('web_search_call.action.sources'))
  assert.doesNotMatch(JSON.stringify(preflight), /PRIVATE|base64|person@example.org|13800000000|old\.example/)
  const asked = JSON.parse(preflight.input[0].content)
  assert.deepEqual(asked.urls, [source.url])
  assert.equal(asked.destination, '京都')
  assert.doesNotMatch(asked.question, /https?:/)
  assert.equal(planner.tool_choice, 'auto')
  assert.equal(planner.max_tool_calls, 2)
  const [context, upload] = planner.input[0].content
  assert.ok(upload.image_url === image)
  assert.doesNotMatch(context.text, /old\.example|PRIVATE-trip-id|PRIVATE-tracker/)
  assert.equal(JSON.parse(context.text).research.facts, '行程含清水寺。[1]')
  assert.deepEqual(result.sources, [source])
  assert.equal(result.reply, '可去清水寺[1]。')
  assert.deepEqual(new Set(result.activity), new Set(['网页搜索', '打开网页', '页内查找']))
  assert.match(progress.join(' '), /网页.*来源/)
})

test('搜索命中、其他套餐、失败或登录页面都不当作已读取指定链接', async () => {
  for (const invalid of [
    output(search, answer('搜索摘要', [source])),
    output(page(source.url, 'failed'), answer('错误提示', [source])),
    output(page(), answer('其他行程', [extra])),
    output(page(), answer('未核实')),
    output(page(), answer('LINK_UNREADABLE 登录后继续', [source])),
  ]) {
    const { send, requests } = mock([invalid])
    await assert.rejects(send(visit), (e) => e.status === 502 && /链接.*截图/.test(e.message))
    assert.equal(requests.length, 1)
  }
  await assert.rejects(mock([research]).send({ ...visit, message: visit.message + ' ' + extra.url }), {
    status: 502,
  })
})

test('有截图但原文无法核实，退回图片并提示，不沿用未核实网页', async () => {
  const { send, requests } = mock([
    output(search, answer('PRIVATE-unverified', [source])),
    output(plan('按图整理。')),
  ])
  const result = await send({ ...visit, images: [image], imageMode: 'memory' })
  const body = requests[1].body
  assert.doesNotMatch(body.input[0].content[0].text, /visit\.example|PRIVATE-unverified/)
  assert.ok(body.input[0].content[1].image_url === image)
  assert.ok(!body.tools.some((t) => t.type === 'web_search'))
  assert.match(result.notice, /图片/)
  assert.equal(result.sources, undefined)
})

test('明确检索与自主联网都要求有效引用，深度研究沿用更高的检索预算', async () => {
  const uncited = output(search, plan('未核实。'))
  for (const message of ['查一下最新开放时间', chat.message])
    await assert.rejects(mock([uncited]).send({ ...chat, message }), { status: 502 })
  const { send, requests } = mock([output(search, answer('景点说明', [source])), output(plan('景点说明[1]。'))])
  const result = await send({ ...chat, message: '深度研究京都的旅行攻略' })
  assert.equal(requests[0].body.max_tool_calls, 8)
  assert.equal(requests[1].body.max_tool_calls, 7)
  assert.deepEqual(result.sources, [source])
  assert.equal(result.reply, '景点说明[1]。')
})

test('飞猪分享链接和简洁链接去重后核实原文，不向模型发送分享字段，截图可补充无法读取的页面', async () => {
  const product = {
    url: 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=987654321',
    title: '行程详情',
  }
  const tail = '&shareId=mock&__password=' + encodeURIComponent('确认示例 口令') + '&_projVer=2.0.35'
  const note = '第3天安排套餐B，保留其他天'
  const body = {
    ...chat,
    day: 2,
    trip: { ...chat.trip, days: Array.from({ length: 3 }, () => ({ stops: [] })) },
    message: product.url + ' ' + product.url + tail + note,
  }
  const check = mock([
    output(page(product.url), answer('已确认套餐。', [product])),
    output(plan('已确认[1]。')),
  ])
  const result = await check.send(body)
  assert.deepEqual(result.sources, [product])
  const first = JSON.parse(check.requests[0].body.input[0].content)
  assert.deepEqual(first.urls, [product.url])
  assert.equal(first.currentDay, 3)
  assert.ok(first.question.includes(note))
  assert.doesNotMatch(JSON.stringify(check.requests), /shareId|__password|_projVer/)
  await assert.rejects(
    mock([output(page(product.url), answer('LINK_UNREADABLE', [product]))]).send(body),
    (e) => e.status === 502 && /飞猪.*截图/.test(e.message),
  )
  const withImage = mock([
    output(page(product.url), answer('LINK_UNREADABLE', [product])),
    output(plan('按图整理。')),
  ])
  const fallback = await withImage.send({ ...body, images: [image], imageMode: 'plan' })
  assert.match(fallback.notice, /图片/)
  const text = withImage.requests[1].body.input[0].content[0].text
  assert.ok(text.includes(note))
  assert.doesNotMatch(text, /fliggy|shareId|__password|_projVer/)
})

test('普通分享链接查询参数和片段名称不影响打开与引用', async () => {
  for (const suffix of ['&access_token=demo', '#session=demo', '&__password=demo', '&code=123&ticket=abc']) {
    const item = { ...source, url: source.url + suffix }
    const check = mock([output(page(item.url), answer('确认方案。', [item])), output(plan('可参考[1]。'))])
    const result = await check.send({ ...visit, message: '读一下 ' + item.url })
    assert.deepEqual(JSON.parse(check.requests[0].body.input[0].content).urls, [item.url])
    assert.deepEqual(result.sources, [item])
  }
})

test('非公开、带用户信息或超出数量限制的网址不会提交给模型', async () => {
  const { send, requests } = mock([])
  for (const link of [
    'http://localhost/secret',
    'http://127.0.0.1/home',
    'https://user:pass@visit.example.org/path',
    [1, 2, 3, 4].map((i) => 'https://example.org/' + i).join(' '),
  ])
    await assert.rejects(send({ ...visit, message: '读取 ' + link }), { status: 400 })
  assert.equal(requests.length, 0)
})

test('普通对话和图片均提供联网与旅行工具，自主使用原生引用时保留行内序号', async () => {
  for (const body of [chat, { ...chat, images: [image] }]) {
    const { send, requests } = mock([output(search, plan('见[详情](' + source.url + ')。', [source]))])
    const result = await send(body)
    const request = requests[0].body
    assert.equal(request.tool_choice, 'auto')
    assert.equal(request.store, false)
    assert.ok(request.tools.some((t) => t.type === 'web_search'))
    assert.deepEqual(
      request.tools
        .filter((t) => t.type === 'function')
        .map((t) => t.name)
        .sort(),
      ['calculate_route', 'get_weather', 'search_places'],
    )
    assert.deepEqual(result.sources, [source])
    assert.equal(result.reply, '见[1]。')
  }
})

test('连续查地点、天气与路线，正确关联调用和编号，未完成工具只返回提示', async () => {
  const weather = { title: '气象来源', url: 'https://weather.example.org/' }
  const executions = []
  const calls = [
    tool('search_places', 'p', { query: '京都', lat: null, lng: null }),
    tool('get_weather', 'w', { lat: 35, lng: 135, days: 2, startDate: null }),
    tool('calculate_route', 'r', { points: [] }),
  ]
  const { send, requests, progress } = mock(
    [
      output({ type: 'reasoning', encrypted_content: 'PRIVATE-reasoning' }, ...calls.slice(0, 2)),
      output(calls[2]),
      output(plan('明天有雨[1]。')),
    ],
    async (name, args, { userId, signal }) => {
      executions.push({ name, args, userId, cancelable: signal instanceof AbortSignal })
      if (name === 'get_weather') return { data: { forecast: '雨' }, source: weather }
      if (name === 'calculate_route') return { data: { error: 'PRIVATE-failure' } }
      return { data: { results: [{ name: '京都' }] } }
    },
  )
  const result = await send()
  assert.deepEqual(
    executions,
    calls.map((c) => ({ name: c.name, args: JSON.parse(c.arguments), userId: 7, cancelable: true })),
  )
  const outputs = requests[2].body.input.filter((i) => i.type === 'function_call_output')
  assert.deepEqual(
    outputs.map((o) => o.call_id),
    ['p', 'w', 'r'],
  )
  assert.equal(JSON.parse(outputs[1].output).sourceIndex, 1)
  assert.deepEqual(result.sources, [weather])
  assert.deepEqual(new Set(result.activity), new Set(['地点查询', '天气预报']))
  assert.match(result.notice, /路线估算/)
  assert.match(progress.join(' '), /地点查询.*天气预报.*路线估算/)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-|call_id/)
})

test('禁止未知工具、重复调用编号、无效参数和超出轮次或次数预算', async () => {
  const one = tool('search_places', 'one')
  for (const invalid of [
    [output(tool('unknown', 'unknown'))],
    [output({ ...one, arguments: '{' })],
    [output({ ...one, arguments: 'a'.repeat(10001) })],
    [output(one), output(one)],
    [output(...Array.from({ length: 9 }, (_, i) => tool('search_places', 'p' + i)))],
    Array.from({ length: 4 }, (_, i) => output(tool('search_places', 'p' + i))),
  ]) {
    let executions = 0
    const { send, requests } = mock(invalid, async () => {
      executions++
      return { data: {} }
    })
    await assert.rejects(send(), (e) => e.status === 502 && /工具|查询/.test(e.message))
    assert.equal(requests.length, invalid.length)
    assert.equal(executions, invalid.length - 1)
  }
})

test('多轮检索按用户请求限频，工具轮次不重复占用次数', async () => {
  const { send, requests } = mock(
    Array.from({ length: 21 }, () => [research, output(plan('已核实[1]。'))]).flat(),
  )
  for (let i = 0; i < 20; i++) await send(visit)
  await assert.rejects(send(visit), { status: 429 })
  assert.equal(requests.length, 40)
  await send(visit, {}, 8)
  assert.equal(requests.length, 42)
})

test('个人 Chat Completions 无法联网时拒绝转用站点密钥，普通对话仍发给指定账户', async () => {
  const personal = {
    personal: true,
    protocol: 'chat',
    model: 'custom',
    baseUrl: 'https://own.example.org/v1',
    apiKey: 'mock-personal',
  }
  const { send, requests } = mock([
    { choices: [{ message: { content: JSON.stringify({ reply: '请核对。', changes: [] }) } }] },
  ])
  for (const body of [visit, { ...chat, message: '帮我搜索开放时间' }])
    await assert.rejects(send(body, personal), (e) => e.status === 400 && /Responses/.test(e.message))
  assert.equal(requests.length, 0)
  await send(chat, personal)
  assert.equal(requests.length, 1)
  const { url, auth, body } = requests[0]
  assert.equal(url, personal.baseUrl + '/chat/completions')
  assert.equal(auth, 'Bearer ' + personal.apiKey)
  assert.equal(body.model, personal.model)
  assert.equal(body.tools, undefined)
  assert.doesNotMatch(JSON.stringify(body), /mock-site|old\.example/)
})

test('兼容拒收 max_tool_calls 的网关，同一地址继续保留联网和工具能力', async () => {
  const requests = []
  const run = createAgent({
    baseUrl: 'https://compat.example.org/v1',
    apiKey: 'mock',
    model: 'test',
    request: async (_, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (body.max_tool_calls)
        return Response.json({ error: { message: 'Unsupported parameter: max_tool_calls' } }, { status: 400 })
      return Response.json(body.tool_choice === 'required' ? research : output(plan('已查证[1]。')))
    },
  })
  const result = await run(7, visit)
  assert.deepEqual(result.sources, [source])
  assert.equal(requests.length, 3)
  assert.equal(requests[0].max_tool_calls, 5)
  for (const body of requests.slice(1)) {
    assert.equal(body.max_tool_calls, undefined)
    assert.ok(body.tools.some((t) => t.type === 'web_search'))
    assert.match(body.instructions, /最多进行/)
  }
  assert.equal(requests[1].tool_choice, 'required')
  assert.ok(requests[2].tools.some((t) => t.name === 'calculate_route'))
})

test('明确要求联网时，只有模型附上的引用而没有成功的网页调用不能视为联网', async () => {
  const { send } = mock([output(answer('有两个景点。', [source]))])
  await assert.rejects(send({ ...chat, message: '查一下最新开放时间' }), { status: 502 })
})
